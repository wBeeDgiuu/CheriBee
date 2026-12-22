require('dotenv').config();
const express = require('express'), fs = require('fs'), multer = require('multer'), bcrypt = require('bcryptjs'), jwt = require('jsonwebtoken');
const SECRET = process.env.JWT_SECRET || 'doi-chuoi-bi-mat', KEY = process.env.GEMINI_API_KEY, MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const DB = 'data/db.json', app = express(), up = multer({ dest: 'data/tmp' });
fs.mkdirSync('data/tmp', { recursive: true }); fs.mkdirSync('data/uploads', { recursive: true });
const load = () => fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB, 'utf8')) : { users: [], lessons: [], tests: [] };
const save = d => fs.writeFileSync(DB, JSON.stringify(d, null, 1));
app.use(express.json({ limit: '2mb' })); app.use(express.static('public')); app.use('/files', express.static('data/uploads'));

const auth = (q, r, n) => { try { q.u = jwt.verify((q.headers.authorization || '').slice(7), SECRET); n(); } catch (e) { r.status(401).json({ error: 'Chưa đăng nhập' }); } };
const admin = (q, r, n) => q.u.role === 'admin' ? n() : r.status(403).json({ error: 'Chỉ admin được dùng' });
const tok = u => ({ token: jwt.sign({ id: u.id, role: u.role, name: u.name }, SECRET, { expiresIn: '30d' }), user: { name: u.name, email: u.email, target: u.target, role: u.role } });

// ---- Tài khoản (người đăng ký đầu tiên là admin) ----
app.post('/api/register', (q, r) => {
  const { name, email, password, target } = q.body, d = load();
  if (!email || !password || password.length < 6) return r.status(400).json({ error: 'Thiếu email hoặc mật khẩu (từ 6 ký tự)' });
  if (d.users.some(u => u.email === email)) return r.status(400).json({ error: 'Email này đã có tài khoản' });
  const u = { id: Date.now(), name, email, target, role: d.users.length ? 'user' : 'admin', hash: bcrypt.hashSync(password, 8) };
  d.users.push(u); save(d); r.json(tok(u));
});
app.post('/api/login', (q, r) => {
  const u = load().users.find(x => x.email === q.body.email);
  if (!u || !bcrypt.compareSync(q.body.password || '', u.hash)) return r.status(400).json({ error: 'Sai email hoặc mật khẩu' });
  r.json(tok(u));
});

// ---- Bài từ vựng (bài > chủ đề > từ) ----
app.get('/api/lessons', auth, (q, r) => r.json(load().lessons.filter(l => l.shared || l.owner === q.u.id)));
app.post('/api/lessons', auth, (q, r) => {
  const d = load(), l = { id: Date.now(), owner: q.u.id, shared: q.u.role === 'admin' && !!q.body.shared, title: q.body.title, topics: q.body.topics };
  d.lessons.push(l); save(d); r.json(l);
});
app.delete('/api/lessons/:id', auth, (q, r) => {
  const d = load(); d.lessons = d.lessons.filter(l => !(l.id == q.params.id && (l.owner === q.u.id || q.u.role === 'admin'))); save(d); r.json({ ok: 1 });
});

// ---- Gemini ----
async function gem(parts) {
  if (!KEY) throw Error('Chưa đặt GEMINI_API_KEY trong file .env');
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts }], generationConfig: { responseMimeType: 'application/json' } })
  });
  const j = await r.json(); if (!r.ok) throw Error(j.error?.message || 'Gemini báo lỗi');
  try { return JSON.parse(j.candidates[0].content.parts[0].text); } catch (e) { throw Error('Gemini trả về JSON chưa hoàn chỉnh, thử lại hoặc tách đề nhỏ hơn'); }
}
app.post('/api/ai/vocab', auth, async (q, r) => {
  try { r.json(await gem([{ text: `Tạo ${q.body.count || 15} từ vựng TOEIC về chủ đề "${q.body.topic}", xếp từ dễ đến khó. Trả về mảng JSON: [{"word":"","ipa":"","vi":"nghĩa tiếng Việt ngắn","example":"câu ví dụ tiếng Anh"}]` }])); }
  catch (e) { r.status(500).json({ error: e.message }); }
});

// ---- Admin: nhập đề TOEIC ----
const EXP = { 1: 6, 2: 25, 3: 39, 4: 30, 5: 30, 6: 16, 7: 54 };
const PROMPT = `Đây là đề thi TOEIC. Trích xuất toàn bộ câu hỏi thành mảng JSON, mỗi phần tử: {"n": số câu 1-200, "part": 1-7, "passage": "đoạn văn dùng chung nếu có", "text": "nội dung câu hỏi (Part 1, 2 có thể rỗng)", "options": ["..."] (Part 2 có 3 lựa chọn, còn lại 4), "answer": "A"|"B"|"C"|"D" chỉ khi tài liệu có đáp án, nếu không có thì "", "script": "lời thoại phần nghe nếu có, không thì rỗng"}. Tuyệt đối không bịa đáp án. Nếu có tài liệu đáp án/script đi kèm thì dùng nó để điền answer và script.`;
const hasN = (f, n) => new RegExp('(^|\\D)0*' + n + '(\\D|$)').test(f.replace(/\.\w+$/, '') + ' ');
function analyze(t) {
  const report = {}, errors = [], aud = p => t.audio.some(f => new RegExp('part\\s*0?' + p, 'i').test(f) || /full|all|listening|toeic/i.test(f));
  for (const p in EXP) {
    const q = t.questions.filter(x => x.part == p);
    report[p] = { q: q.length, exp: EXP[p], ans: q.filter(x => x.answer).length, img: p == 1 ? q.filter(x => t.images.some(f => hasN(f, x.n))).length : 0, audio: p < 5 && aud(p), script: q.filter(x => x.script).length };
  }
  for (const x of t.questions) {
    const why = [];
    if (!x.answer) why.push('thiếu đáp án');
    if (x.part >= 2 && (x.options || []).length < (x.part == 2 ? 3 : 4)) why.push('thiếu lựa chọn');
    if (x.part == 1 && !t.images.some(f => hasN(f, x.n))) why.push('thiếu hình');
    if (why.length) errors.push({ n: x.n, part: x.part, text: x.text, answer: x.answer, why });
  }
  return { report, errors };
}
app.post('/api/admin/import', auth, admin, up.fields([{ name: 'pdf', maxCount: 1 }, { name: 'key', maxCount: 1 }, { name: 'audio' }, { name: 'images' }]), async (q, r) => {
  try {
    const id = Date.now(), dir = `data/uploads/${id}`; fs.mkdirSync(dir, { recursive: true });
    const mv = f => { fs.renameSync(f.path, `${dir}/${f.originalname}`); return f.originalname; };
    const audio = (q.files.audio || []).map(mv), images = (q.files.images || []).map(mv);
    const parts = [], pdf = (q.files.pdf || [])[0], key = (q.files.key || [])[0];
    if (!pdf) return r.status(400).json({ error: 'Cần chọn file PDF của đề' });
    parts.push({ inline_data: { mime_type: 'application/pdf', data: fs.readFileSync(pdf.path).toString('base64') } });
    if (key) parts.push(/pdf/.test(key.mimetype) ? { inline_data: { mime_type: 'application/pdf', data: fs.readFileSync(key.path).toString('base64') } } : { text: 'Đáp án/script:\n' + fs.readFileSync(key.path, 'utf8') });
    parts.push({ text: PROMPT });
    const questions = await gem(parts);
    [pdf, key].forEach(f => f && fs.existsSync(f.path) && fs.unlinkSync(f.path));
    const d = load(); d.tests.push({ id, name: q.body.name || 'Đề mới', questions, audio, images }); save(d); r.json({ id });
  } catch (e) { r.status(500).json({ error: e.message }); }
});
app.get('/api/admin/tests', auth, admin, (q, r) => r.json(load().tests.map(t => ({ id: t.id, name: t.name, count: t.questions.length }))));
app.get('/api/admin/tests/:id', auth, admin, (q, r) => {
  const t = load().tests.find(x => x.id == q.params.id); if (!t) return r.status(404).json({ error: 'Không thấy đề' });
  r.json({ name: t.name, ...analyze(t) });
});
app.put('/api/admin/tests/:id/q/:n', auth, admin, (q, r) => {
  const d = load(), t = d.tests.find(x => x.id == q.params.id), x = t && t.questions.find(k => k.n == q.params.n);
  if (!x) return r.status(404).json({ error: 'Không thấy câu' });
  Object.assign(x, q.body); save(d); r.json({ ok: 1 });
});

app.listen(process.env.PORT || 3000, () => console.log('CheriBee chạy tại http://localhost:' + (process.env.PORT || 3000)));
