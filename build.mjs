// 노션 DB를 읽어 정적 HTML 위젯을 만드는 스크립트
// 사용법: NOTION_TOKEN=... node build.mjs        (실제 빌드 -> dist/)
//         node build.mjs --sample               (샘플 데이터 미리보기 -> preview/)
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = process.argv.includes('--sample');
const outDir = path.join(here, SAMPLE ? 'preview' : 'dist');
const config = JSON.parse(await fs.readFile(path.join(here, 'config.json'), 'utf8'));

// ---------- 노션 API ----------
const NOTION_VERSION = '2022-06-28';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function notion(pathname, body) {
  const token = process.env.NOTION_TOKEN;
  if (!token) throw new Error('NOTION_TOKEN 환경 변수가 없어요. GitHub Secrets에 등록했는지 확인해 주세요.');
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch('https://api.notion.com/v1' + pathname, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Notion-Version': NOTION_VERSION,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429 || res.status >= 500) {
      const wait = Number(res.headers.get('retry-after')) || 1 + attempt;
      await sleep(wait * 1000);
      continue;
    }
    if (!res.ok) {
      let msg = '';
      try { msg = (await res.json()).message || ''; } catch {}
      throw new Error(`노션 API 오류 ${res.status} (${pathname.split('?')[0]}): ${msg}`);
    }
    return res.json();
  }
  throw new Error('노션 API가 계속 실패해요. 잠시 후 다시 실행해 주세요.');
}

// ---------- 속성 읽기 도우미 ----------
function plain(rich) {
  return (rich || []).map((t) => t.plain_text).join('');
}
function titleOf(page) {
  for (const p of Object.values(page.properties)) if (p.type === 'title') return plain(p.title).trim();
  return '';
}
function safeUrl(u) {
  if (!u || typeof u !== 'string') return '';
  try {
    const x = new URL(u.trim());
    return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : '';
  } catch {
    return '';
  }
}
function urlProp(p) {
  if (!p) return '';
  if (p.type === 'url') return safeUrl(p.url);
  if (p.type === 'rich_text') return safeUrl(plain(p.rich_text));
  if (p.type === 'files') {
    const f = p.files[0];
    if (!f) return '';
    return safeUrl(f.type === 'external' ? f.external.url : f.file?.url);
  }
  return '';
}
// 알라딘 표지 주소(.../cover500/k532135015_1.jpg)에서 책등 주소(.../spineflip/K532135015_d.jpg)를 만들어요
function aladinSpineFromCover(cover) {
  const m = /^(https:\/\/image\.aladin\.co\.kr\/product\/\d+\/\d+\/)cover[a-z0-9]*\/([A-Za-z]?\d+)_1\.(?:jpg|png)(?:\?.*)?$/i.exec(cover || '');
  return m ? `${m[1]}spineflip/${m[2].toUpperCase()}_d.jpg` : '';
}
function numberProp(p) {
  return p && p.type === 'number' && typeof p.number === 'number' ? p.number : 0;
}
function dateProp(p) {
  const s = p && p.type === 'date' && p.date ? p.date.start : '';
  return /^\d{4}-\d{2}-\d{2}/.test(s || '') ? s.slice(0, 10) : '';
}
function starCount(p) {
  const name = p && p.type === 'select' && p.select ? p.select.name : '';
  return [...name].filter((c) => c === '⭐' || c === '★').length;
}

// ---------- 진단: 연동이 실제로 볼 수 있는 DB 목록 ----------
async function explainVisibleDatabases(wantedId) {
  console.log('');
  console.log('=== 진단: DB를 찾지 못했어요. 이 연동이 볼 수 있는 DB 목록이에요 ===');
  console.log(`config.json의 databaseId: ${wantedId}`);
  try {
    const found = [];
    let cursor;
    do {
      const body = { filter: { property: 'object', value: 'database' }, page_size: 100 };
      if (cursor) body.start_cursor = cursor;
      const r = await notion('/search', body);
      found.push(...r.results);
      cursor = r.has_more ? r.next_cursor : undefined;
    } while (cursor);
    if (!found.length) {
      console.log('볼 수 있는 DB가 하나도 없어요. 연동이 어느 DB/페이지에도 연결되지 않았거나, 다른 워크스페이스의 연동이에요.');
    }
    for (const d of found) {
      console.log(`- ${plain(d.title) || '(제목 없음)'}  →  ${d.id.replace(/-/g, '')}`);
    }
    console.log('위 목록에 "전체 책장"이 있으면 그 옆 32자리를 config.json의 databaseId에 넣어 주세요.');
  } catch (e) {
    console.log('목록 조회도 실패했어요: ' + e.message);
  }
  console.log('=== 진단 끝 ===');
  console.log('');
}

// ---------- 실제 데이터 ----------
async function fetchBooks(w) {
  if (!/^[0-9a-f]{32}$/i.test(w.databaseId.replace(/-/g, ''))) {
    throw new Error(`config.json의 databaseId를 실제 DB ID(32자리)로 바꿔 주세요. 현재 값: ${w.databaseId}`);
  }
  const pages = [];
  let cursor;
  do {
    const body = { page_size: 100 };
    if (w.filter) body.filter = { property: w.filter.property, select: { equals: w.filter.select } };
    if (cursor) body.start_cursor = cursor;
    let r;
    try {
      r = await notion(`/databases/${w.databaseId}/query`, body);
    } catch (err) {
      if (String(err.message).includes('404')) await explainVisibleDatabases(w.databaseId);
      throw err;
    }
    pages.push(...r.results);
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);

  await loadCatNames(pages.filter((pg) => !pg.archived), w);
  return pages.filter((pg) => !pg.archived).map((pg) => toBook(pg, w));
}

// 분야(대분류) 이름 캐시
const catCache = {};
async function loadCatNames(pages, w) {
  const P = w.properties;
  for (const pg of pages) {
    const rel = pg.properties[P.category];
    if (!rel || rel.type !== 'relation') continue;
    for (const x of rel.relation) {
      if (catCache[x.id] !== undefined) continue;
      const cp = await notion(`/pages/${x.id}`);
      catCache[x.id] = titleOf(cp);
      await sleep(350);
    }
  }
}
// 진단용: 페이지가 가진 속성 이름·유형·값 미리보기를 한 줄로
function describeProps(pg) {
  return Object.entries(pg.properties)
    .map(([name, p]) => {
      let v = '';
      if (p.type === 'files') v = (p.files[0] && (p.files[0].external?.url || p.files[0].file?.url)) || '';
      else if (p.type === 'url') v = p.url || '';
      else if (p.type === 'rich_text') v = plain(p.rich_text);
      return `${name}[${p.type}]${v ? '=' + String(v).slice(0, 50) : ''}`;
    })
    .join(' / ');
}
let diagDone = false;
function toBook(pg, w) {
  const P = w.properties;
  const pr = pg.properties;
  const rel = pr[P.category];
  let cover = urlProp(pr[P.cover]);
  if (!cover && pg.cover) cover = safeUrl(pg.cover.type === 'external' ? pg.cover.external.url : pg.cover.file?.url);
  let spine = urlProp(pr[P.spine]);
  if (!spine && w.deriveSpine === 'aladin') spine = aladinSpineFromCover(cover);
  return {
    t: titleOf(pg) || '(제목 없음)',
    u: safeUrl(pg.url),
    c: cover,
    s: spine,
    p: numberProp(pr[P.pages]),
    d: dateProp(pr[P.date]),
    r: starCount(pr[P.rating]),
    k: rel && rel.type === 'relation' ? rel.relation.map((x) => catCache[x.id]).filter(Boolean) : [],
  };
}

// ---------- 지금 읽는 책 ("빌린 책" DB의 독서 중 + 관계형으로 전체 책장 연결) ----------
async function fetchReading(w) {
  const R = w.reading;
  if (!R) return [];
  try {
    const id = R.databaseId.replace(/-/g, '');
    const schema = await notion(`/databases/${id}`);
    const prop = schema.properties[R.filter.property];
    if (!prop) throw new Error(`"${R.filter.property}" 속성을 찾지 못했어요.`);
    if (prop.type !== 'select' && prop.type !== 'status') throw new Error(`"${R.filter.property}" 속성이 선택/상태 유형이 아니에요 (${prop.type}).`);
    const filter = { property: R.filter.property, [prop.type]: { equals: R.filter.value } };
    const loans = [];
    let cursor;
    do {
      const body = { page_size: 100, filter };
      if (cursor) body.start_cursor = cursor;
      const r = await notion(`/databases/${id}/query`, body);
      loans.push(...r.results);
      cursor = r.has_more ? r.next_cursor : undefined;
    } while (cursor);

    // 현재 대출 중인 책은 "빌린 책" 페이지로, 그 외에는 전체 책장 페이지로 연결 (연결이 없으면 빌린 책 페이지)
    const L = R.loan || {};
    const loanProp = L.property || '상태';
    const loanValues = L.values || ['대출중', '연체 중'];
    const statusOf = (pg) => {
      const p = pg.properties[loanProp];
      return p ? (p.select && p.select.name) || (p.status && p.status.name) || '' : '';
    };
    // 반납까지 남은 일수: "언제 반납 해?" 수식 결과 (예: "7 일전", "D-DAY", "연체 1일째"), 대출 중인 책에만 표시
    const dueProp = R.due || '언제 반납 해?';
    const dueOf = (pg) => {
      const p = pg.properties[dueProp];
      if (!p || p.type !== 'formula') return '';
      const f = p.formula;
      return String((f.type === 'string' ? f.string : f.type === 'number' ? f.number : '') ?? '').trim();
    };
    const dueUrgent = (t) => {
      if (/D-?DAY|연체/i.test(t)) return 1;
      const m = /(\d+)\s*일\s*전/.exec(t);
      return m && Number(m[1]) <= 2 ? 1 : 0;
    };
    const loanId = (pg) => String(pg.id).replace(/-/g, ''); // 트래커가 읽은 양을 찾을 때 쓰는 "빌린 책" 행 id
    const out = [];
    const seen = new Set();
    const hideStatuses = R.hideStatuses || [];
    const fp = loans.length ? loans[0].properties[R.filter.property] : null;
    const fval = (pg) => { const q = pg.properties[R.filter.property]; return q ? (q.select && q.select.name) || (q.status && q.status.name) || '' : ''; };
    console.log(`  [읽는 책 조건] ${R.filter.property} = "${R.filter.value}" 인 "빌린 책" 행 ${loans.length}개`);
    for (const loan of loans.filter((x) => !x.archived)) {
      console.log(`  [행] ${titleOf(loan) || '(제목 없음)'} — ${loanProp} ${statusOf(loan) || '없음'}, ${R.filter.property} ${fval(loan) || '없음'}, 마지막 수정 ${loan.last_edited_time}, 주소 끝 ${String(loan.url).slice(-8)}`);
      if (hideStatuses.includes(statusOf(loan))) {
        console.log(`    → 상태가 "${statusOf(loan)}"라서 지금 읽는 책에서 제외 (hideStatuses)`);
        continue;
      }
      const onLoan = loanValues.includes(statusOf(loan));
      const due = onLoan ? dueOf(loan) : '';
      const rel = loan.properties[R.relation];
      const ids = rel && rel.type === 'relation' ? rel.relation.map((x) => x.id) : [];
      if (!ids.length) {
        console.log(`  · ${titleOf(loan) || '(제목 없음)'} — 전체 책장 연결 없음 (표지·별점 없이 제목만 표시)`);
        out.push({ t: titleOf(loan) || '(제목 없음)', u: safeUrl(loan.url), c: '', s: '', p: 0, d: '', r: 0, k: [], x: due, xr: dueUrgent(due), i: loanId(loan) });
        continue;
      }
      for (const bid of ids) {
        if (seen.has(bid)) continue;
        seen.add(bid);
        const bp = await notion(`/pages/${bid}`);
        await loadCatNames([bp], w);
        const book = toBook(bp, w);
        if (!diagDone) {
          diagDone = true;
          console.log(`  [진단] 연결된 "${book.t}" 페이지의 속성: ${describeProps(bp)}`);
          console.log(`  [진단] 페이지 표지(cover): ${bp.cover ? bp.cover.type : '없음'}`);
        }
        console.log(`  · ${book.t} — 전체 책장 연결됨, 표지 ${book.c ? '있음' : '없음'}, 별점 ${book.r || '없음'}`);
        if (onLoan) book.u = safeUrl(loan.url);
        book.x = due;
        book.xr = dueUrgent(due);
        book.i = loanId(loan);
        out.push(book);
        await sleep(350);
      }
    }
    return out;
  } catch (err) {
    console.log('⚠ 지금 읽는 책을 가져오지 못했어요 (책장은 그대로 만들어요): ' + err.message);
    if (String(err.message).includes('404')) console.log('  → "빌린 책" DB에 위젯용 노션 연동(책장 위젯)이 연결됐는지 확인해 주세요.');
    return [];
  }
}

// ---------- 샘플 데이터 (미리보기용, 가상의 책) ----------
function sampleBooks() {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const cats = ['문학', '역사', '과학', '철학', '예술', '사회'];
  const hues = [8, 28, 48, 150, 190, 215, 265, 320];
  const svgUri = (svg) => 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
  const spine = (hue, h) =>
    svgUri(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="${h}" viewBox="0 0 40 ${h}"><rect width="40" height="${h}" fill="hsl(${hue},45%,62%)"/><rect y="${h * 0.12}" width="40" height="3" fill="hsl(${hue},40%,92%)"/><rect y="${h * 0.88}" width="40" height="3" fill="hsl(${hue},40%,92%)"/></svg>`);
  const cover = (hue, n) =>
    svgUri(`<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300" viewBox="0 0 200 300"><rect width="200" height="300" fill="hsl(${hue},45%,70%)"/><circle cx="100" cy="120" r="46" fill="hsl(${hue},40%,92%)"/><text x="100" y="250" font-size="22" text-anchor="middle" fill="hsl(${hue},40%,25%)" font-family="sans-serif">샘플 ${n}</text></svg>`);
  const out = [];
  const make = (n, year, maxDate) => {
    for (let i = 0; i < n; i++) {
      const id = out.length + 1;
      const hue = hues[Math.floor(rnd() * hues.length)];
      const month = 1 + Math.floor(rnd() * (year === 2026 ? 11 : 12));
      const day = 1 + Math.floor(rnd() * 27);
      const hasSpine = rnd() < 0.6;
      const k = [cats[Math.floor(rnd() * cats.length)]];
      if (rnd() < 0.25) k.push(cats[Math.floor(rnd() * cats.length)]);
      out.push({
        t: `샘플 도서 ${String(id).padStart(2, '0')}`,
        u: 'https://www.notion.so/',
        c: cover(hue, id),
        s: hasSpine ? spine(hue, 300 + Math.floor(rnd() * 90)) : '',
        p: 120 + Math.floor(rnd() * 700),
        d: year ? `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` : '',
        r: 1 + Math.floor(rnd() * 5),
        k: [...new Set(k)],
      });
    }
  };
  make(30, 2025);
  make(22, 2026);
  make(3, 0);
  return out;
}

function sampleReading() {
  const all = sampleBooks();
  const dues = [['7 일전', 0], ['2 일전', 1], ['연체 1일째', 1]];
  const prog = ['87/378', '', '4/15']; // 미리보기용 가상 읽은 양
  return [all[3], all[10], all[40]].map((b, i) => ({ ...b, d: '', x: dues[i][0], xr: dues[i][1], g: prog[i] }));
}

// ---------- 연간 책장 실시간 조회 가능 여부 ----------
// 트래커(Cloudflare Worker)는 아래 규칙으로 책을 읽어요. config.json이 이 규칙과 다르면 달라 보일 수 있어서 실시간 조회를 끄고 만들어 둔 책장만 보여줘요.
const LIVE_PROPS = { date: '읽은 날', pages: '페이지', cover: '표지', spine: '책등 이미지', rating: '별점', category: '대분류' };
function liveBooksOk(w) {
  if (w.live === false) return { ok: false, why: 'config.json에서 live:false' };
  if (SAMPLE) return { ok: false, why: '미리보기' };
  if (!w.filter || w.filter.property !== '상태' || w.filter.select !== '읽었음') return { ok: false, why: "필터가 '상태 = 읽었음'이 아님" };
  if (w.deriveSpine !== 'aladin') return { ok: false, why: "deriveSpine이 'aladin'이 아님" };
  for (const [k, v] of Object.entries(LIVE_PROPS)) {
    if ((w.properties || {})[k] !== v) return { ok: false, why: `속성 이름 '${k}'가 '${v}'가 아님` };
  }
  return { ok: true };
}

// ---------- HTML 만들기 ----------
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const jsonForHtml = (o) =>
  JSON.stringify(o).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

async function buildWidget(w) {
  const books = SAMPLE ? sampleBooks() : await fetchBooks(w);
  const template = await fs.readFile(path.join(here, 'templates', `${w.layout}.html`), 'utf8');
  const reading = SAMPLE ? sampleReading() : await fetchReading(w);
  const live = liveBooksOk(w);
  const payload = { config: { title: w.title, heightMode: w.heightMode || 'natural', baseHeight: w.baseHeight || 170, reading: !!w.reading, act: !!w.reading && w.actions !== false, detail: w.detail !== false, live: live.ok, dbId: live.ok ? String(w.databaseId).replace(/-/g, '').toLowerCase() : '' }, books, reading };
  const html = template.replace('__TITLE__', escHtml(w.title)).replace('__DATA__', () => jsonForHtml(payload));
  const dir = path.join(outDir, w.slug);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'index.html'), html);
  console.log(`  실시간 조회: ${live.ok ? '켜짐' : '꺼짐 (' + live.why + ')'}`);
  console.log(`✔ ${w.slug}: 책 ${books.length}권 (책등 주소 ${books.filter((b) => b.s).length}권), 지금 읽는 책 ${reading.length}권`);
}

await fs.rm(outDir, { recursive: true, force: true });
await fs.mkdir(outDir, { recursive: true });
for (const w of config.widgets) await buildWidget(w);
const first = config.widgets[0].slug;
await fs.writeFile(
  path.join(outDir, 'index.html'),
  `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${escHtml(first)}/"><a href="${escHtml(first)}/">이동</a>`
);
console.log(`완료 → ${path.relative(process.cwd(), outDir) || outDir}`);
