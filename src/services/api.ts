import type { Booking, Course, Faq, Review, Transaction, User } from '../types'
import type { TeacherProfile, TeacherQuery } from '../types/teacher'

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:3001'
// Bản build triển khai tĩnh (Vercel) không có JSON Server: dùng máy chủ giả lập trong trình duyệt.
// Đặt VITE_API_URL=local để dùng chế độ này cả khi chạy trên máy.
const USE_LOCAL = import.meta.env.VITE_API_URL === 'local' || (import.meta.env.PROD && !import.meta.env.VITE_API_URL)

async function request(path: string, init?: RequestInit) {
  const options = { ...init, headers: init?.body ? { 'Content-Type': 'application/json' } : undefined }
  const response = USE_LOCAL
    ? await (await import('./localApi')).localFetch(path, options)
    : await fetch(`${API_URL}${path}`, options)
  if (!response.ok) throw new Error(`Mock API error: ${response.status}`)
  return response
}
const get = async <T,>(path: string, signal?: AbortSignal): Promise<T> => (await request(path, { signal })).json()
async function send<T>(method: 'POST' | 'PATCH', path: string, body: unknown): Promise<T> {
  try {
    return await (await request(path, { method, body: JSON.stringify(body) })).json()
  } catch (error) {
    // Một số tiện ích trình duyệt (vd. "Allow CORS") ghi đè CORS và bỏ PATCH khỏi danh sách cho phép,
    // khiến trình duyệt báo "Failed to fetch". Khi đó gộp thay đổi vào bản ghi hiện tại và gửi bằng PUT.
    if (method !== 'PATCH' || !(error instanceof TypeError)) throw error
    const current = await get<Record<string, unknown>>(path)
    return (await request(path, { method: 'PUT', body: JSON.stringify({ ...current, ...(body as object) }) })).json()
  }
}

/** Bỏ dấu tiếng Việt và chữ hoa để "kiet" khớp "Kiệt" */
const normalize = (value: string) =>
  value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim()

/** Bỏ các từ chỉ loại tìm kiếm ("khoá học", "giáo viên", "gv") khỏi từ khoá, giữ nguyên dấu phần còn lại. */
const KIND_WORDS = { course: [['khoa', 'hoc'], ['khoa']], teacher: [['giao', 'vien'], ['gv']] }
function dropKindWords(q: string, kind: keyof typeof KIND_WORDS) {
  const tokens = q.trim().split(/\s+/).filter(Boolean)
  const plain = tokens.map(normalize)
  const kept: string[] = []
  let found = false
  for (let i = 0; i < tokens.length; i++) {
    const phrase = KIND_WORDS[kind].find((words) => words.every((word, j) => plain[i + j] === word))
    if (phrase) {
      found = true
      i += phrase.length - 1
    } else kept.push(tokens[i])
  }
  return { found, text: kept.join(' ') }
}

/**
 * Ô tìm kiếm trên header ("Tìm giáo viên, khoá học") chọn trang kết quả:
 * có chữ "khoá học" → trang Khoá học; có "giáo viên"/"gv" → trang Giáo viên;
 * còn lại: chỉ khớp khoá học thì sang Khoá học, ngược lại sang Giáo viên.
 */
export async function headerSearchPath(q: string) {
  const to = (base: string, text: string) => (text ? `${base}?${new URLSearchParams({ q: text })}` : base)
  const course = dropKindWords(q, 'course')
  if (course.found) return to('/courses', course.text)
  const teacher = dropKindWords(q, 'teacher')
  if (teacher.found) return to('/teachers', teacher.text)
  try {
    const [teachers, courses] = await Promise.all([getTeachers({ q, limit: '1' }), getCourses()])
    if (teachers.total === 0 && courses.some((item) => courseMatches(item, q))) return to('/courses', q)
  } catch {
    // Lỗi mạng: vẫn mở trang Giáo viên, trang đó tự hiện thông báo lỗi.
  }
  return to('/teachers', q)
}

/**
 * Hiểu câu tìm kiếm: "hsk6", "HSK 6" → lọc trình độ HSK 6; phần chữ còn lại tìm theo
 * tên, hình thức học, chủ đề và giới thiệu (không phân biệt dấu). Không tìm trong chứng chỉ vì
 * gần như giáo viên nào cũng có dòng "HSK 5 – …/300 điểm".
 */
function parseSearch(q = '') {
  let hsk = ''
  const text = q.replace(/hsk\s*([1-6])\b/gi, (_, level: string) => {
    hsk = level
    return ' '
  })
  return { hsk, words: normalize(text).split(' ').filter(Boolean) }
}

export async function getTeachers(params: TeacherQuery = {}, signal?: AbortSignal) {
  const search = parseSearch(dropKindWords(params.q ?? '', 'teacher').text)
  if (params.hsk && search.hsk && params.hsk !== search.hsk) return { data: [] as TeacherProfile[], total: 0 }
  const hsk = params.hsk || search.hsk
  const qs = new URLSearchParams()
  if (hsk) qs.set('hsk', hsk)
  if (params.mode)
    params.mode
      .split(',')
      .filter(Boolean)
      .forEach((mode) => qs.append('mode', mode))
  if (params.minRating) qs.set('rating_gte', params.minRating)
  if (params.maxPrice) qs.set('price_lte', params.maxPrice)
  if (params.featured) qs.set('featured', params.featured)
  const sorts: Record<string, [string, string]> = {
    'price-asc': ['price', 'asc'],
    'price-desc': ['price', 'desc'],
    rating: ['rating', 'desc'],
    featured: ['featuredOrder', 'asc'],
  }
  const [field, order] = sorts[params.sort || 'rating'] || sorts.rating
  qs.set('_sort', field)
  qs.set('_order', order)
  const page = Number(params.page) || 1
  const limit = Number(params.limit) || 9
  if (search.words.length) {
    // Có chữ cần tìm: lấy toàn bộ kết quả đã lọc/sắp xếp rồi tìm không dấu và chia trang tại đây
    const all = await get<TeacherProfile[]>(`/teachers?${qs}`, signal)
    const found = all.filter((teacher) => {
      const mode = { online: 'online', offline: 'offline', hybrid: 'ket hop' }[teacher.mode]
      const haystack = normalize(`${teacher.name} ${mode} ${teacher.topics} ${teacher.bio} ${(teacher.intro ?? []).join(' ')}`)
      return search.words.every((word) => haystack.includes(word))
    })
    return { data: found.slice((page - 1) * limit, page * limit), total: found.length }
  }
  qs.set('_page', String(page))
  qs.set('_limit', String(limit))
  const response = await request(`/teachers?${qs}`, { signal })
  return {
    data: (await response.json()) as TeacherProfile[],
    total: Number(response.headers.get('X-Total-Count')),
  }
}
export const getTeacher = (id: string, signal?: AbortSignal) => get<TeacherProfile>(`/teachers/${id}`, signal)
export const getTeachersByIds = (ids: string[], signal?: AbortSignal) =>
  get<TeacherProfile[]>(`/teachers?${ids.map((id) => `id=${id}`).join('&')}`, signal)
export const updateTeacher = (id: string, data: Partial<TeacherProfile>) =>
  send<TeacherProfile>('PATCH', `/teachers/${id}`, data)

export const getCourses = (signal?: AbortSignal) => get<Course[]>('/courses?_sort=popularity', signal)

/**
 * Tìm khoá học theo cùng quy tắc với giáo viên: "hsk 5" khớp khoá có trình độ chứa HSK 5
 * (vd "HSK 5–6", "HSK 4+"); phần chữ còn lại tìm trong tên, trình độ, mục tiêu, mô tả, lộ trình.
 */
export function courseMatches(course: Course, q: string) {
  const search = parseSearch(dropKindWords(q, 'course').text)
  if (search.hsk) {
    const [from, to] = (course.level.match(/\d/g) ?? []).map(Number)
    const max = course.level.includes('+') ? 6 : (to ?? from)
    if (!(Number(search.hsk) >= from && Number(search.hsk) <= max)) return false
  }
  const haystack = normalize(
    `${course.title} ${course.level} ${course.goal} ${course.badge} ${course.description} ${course.roadmap.map((step) => step.content).join(' ')}`,
  )
  return search.words.every((word) => haystack.includes(word))
}
export const getCourse = (id: string, signal?: AbortSignal) => get<Course>(`/courses/${id}`, signal)

export const findUserByEmail = async (email: string) =>
  (await get<User[]>(`/users?email=${encodeURIComponent(email.trim().toLowerCase())}`))[0]
export const getUser = (id: string, signal?: AbortSignal) => get<User>(`/users/${id}`, signal)
export const createUser = (data: User) => send<User>('POST', '/users', data)
export const updateUser = (id: string, data: Partial<User>) => send<User>('PATCH', `/users/${id}`, data)

export const getBookings = (userId: string, signal?: AbortSignal) =>
  get<Booking[]>(`/bookings?userId=${userId}&_sort=start&_order=desc`, signal)
export const getTeacherBookings = (teacherId: string, signal?: AbortSignal) =>
  get<Booking[]>(`/bookings?teacherId=${teacherId}&status_ne=cancelled`, signal)
export const getBookingByCode = async (code: string, signal?: AbortSignal) =>
  (await get<Booking[]>(`/bookings?code=${code}`, signal))[0]
export const getAllBookingCodes = async () => (await get<Booking[]>('/bookings')).map((booking) => booking.code)
export const createBooking = (data: Booking) => send<Booking>('POST', '/bookings', data)
export const updateBooking = (id: string, data: Partial<Booking>) => send<Booking>('PATCH', `/bookings/${id}`, data)

export const getTransactions = (userId: string, signal?: AbortSignal) =>
  get<Transaction[]>(`/transactions?userId=${userId}&_sort=createdAt&_order=desc`, signal)
export const getAllTransactionCodes = async () =>
  (await get<Transaction[]>('/transactions')).map((transaction) => transaction.code)
export const createTransaction = (data: Transaction) => send<Transaction>('POST', '/transactions', data)

export const getReviews = (teacherId: string, signal?: AbortSignal) =>
  get<Review[]>(`/reviews?teacherId=${teacherId}&_sort=createdAt&_order=desc`, signal)
export const getUserReviews = (userId: string, signal?: AbortSignal) => get<Review[]>(`/reviews?userId=${userId}`, signal)
export const createReview = (data: Review) => send<Review>('POST', '/reviews', data)
export const updateReview = (id: string, data: Partial<Review>) => send<Review>('PATCH', `/reviews/${id}`, data)

export const getFaqs = (signal?: AbortSignal) => get<Faq[]>('/faqs', signal)

export async function createTicket(data: { topic: string; email: string; content: string; userId?: string }) {
  const count = (await get<unknown[]>('/tickets')).length
  const code = `HT-2026-${String(count + 1).padStart(4, '0')}`
  return send<{ code: string }>('POST', '/tickets', {
    id: `ht${Date.now()}`,
    code,
    ...data,
    createdAt: new Date().toISOString(),
  })
}
