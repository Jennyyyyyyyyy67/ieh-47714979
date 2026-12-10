// 自動測試：用假的 Gemini 回覆，測整個流程（本機試用模式）
// 執行方式：先在專案資料夾開伺服器 `python3 -m http.server 8765`，再 `node tests/e2e.mjs`
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const BASE = process.env.BASE || 'http://localhost:8765/?local=1';
const SHOTS = process.env.SHOTS || '';
const XLSX_LIB = process.env.XLSX_LIB || '';
const FAKE_ROSTER = process.env.FAKE_ROSTER || '';
const FAKE_PLACES = process.env.FAKE_PLACES || '';
const FAKE_ZIP = process.env.FAKE_ZIP || '';
const LIBS_DIR = process.env.LIBS_DIR || '';
import { readFileSync } from 'node:fs';
// 假的郵差（Google Apps Script）：記住排程，用 JSONP 回答狀態
const POSTMAN_URL = 'https://script.google.com/macros/s/FAKE_POSTMAN/exec';
const fakePostman = { job: null, posts: [], secret: 'test-postman-secret-123', fail: false };
async function mockPostman(p) {
  await p.route('https://script.google.com/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    if (req.method() === 'POST') {
      const b = JSON.parse(req.postData() || '{}');
      fakePostman.posts.push(b);
      if (b.secret === fakePostman.secret) {
        if (b.action === 'schedule') fakePostman.job = { ...b.job, lineCount: b.job.line.length, hasFb: !!b.job.fb, hasIg: !!b.job.ig, photoCount: (b.job.photos || []).length, status: 'scheduled', results: {} };
        if (b.action === 'cancel' && fakePostman.job) fakePostman.job.status = 'cancelled';
        if (b.action === 'retry' && fakePostman.job) fakePostman.job = { ...fakePostman.job, retryId: b.retryId, status: 'sent', sentAt: Date.now(), results: { line: { ok: true, msg: '發給所有好友，2 個泡泡' }, fb: { ok: true, msg: 'FB 粉專已發文' } } };
      }
      return route.fulfill({ status: 200, body: '{}' });
    }
    const cb = u.searchParams.get('callback');
    let out;
    if (u.searchParams.get('secret') !== fakePostman.secret) out = { ok: false, error: '郵差密碼不對。請到網站「設定」重新貼上。' };
    else if (u.searchParams.get('action') === 'check') out = { ok: true, triggerOn: true, dryRun: false, lineTest: false, line: { ok: true, name: '測試官方帳號', quota: 3000, used: 120, friends: 108 }, fb: { ok: true, name: '測試粉專' }, ig: { ok: true, name: '@test_ig' }, drive: { ok: true } };
    else out = { ok: true, triggerOn: true, job: fakePostman.job };
    return route.fulfill({ status: 200, contentType: 'application/javascript', body: `${cb}(${JSON.stringify(out)});` });
  });
}
const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(['✅', name]); }
  catch (e) { results.push(['❌', name, e.message.split('\n')[0]]); }
};

const geminiCalls = [];
async function mockGemini(page) {
  if (XLSX_LIB) await page.route('https://cdnjs.cloudflare.com/ajax/libs/xlsx/**', r => r.fulfill({ body: readFileSync(XLSX_LIB), contentType: 'application/javascript' }));
  if (LIBS_DIR) {
    const js = (file) => (r) => r.fulfill({ body: readFileSync(file), contentType: 'application/javascript' });
    // PDF 工具：故意讓第一個 CDN（cdnjs）壞掉，測試會自動換第二個（jsdelivr）
    await page.route('https://cdnjs.cloudflare.com/ajax/libs/pdf.js/**', r => r.fulfill({ status: 404, body: 'not found' }));
    await page.route('https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/**', r => {
      const f = new URL(r.request().url()).pathname.split('/pdfjs-dist@3.11.174/')[1];
      r.fulfill({ body: readFileSync(`${LIBS_DIR}/pdfjs-dist-3.11.174/package/${f}`), contentType: f.endsWith('.js') ? 'application/javascript' : 'application/octet-stream' });
    });
    await page.route('https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js', js(`${LIBS_DIR}/jszip-3.10.1/package/dist/jszip.min.js`));
    await page.route('https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.6.0/mammoth.browser.min.js', js(`${LIBS_DIR}/mammoth-1.6.0/package/mammoth.browser.min.js`));
  }
  await page.route('https://generativelanguage.googleapis.com/**', async route => {
    const req = route.request();
    const url = req.url();
    if (url.includes('/models?')) {
      return route.fulfill({ json: { models: ['gemini-3.8-flash', 'gemini-3.8-flash-lite', 'gemini-3.5-flash', 'gemini-3.8-pro'].map(n => ({ name: `models/${n}`, supportedGenerationMethods: ['generateContent'] })) } });
    }
    if (url.includes('/models/gemini-0-nope-lite:')) {
      return route.fulfill({ status: 404, json: { error: { code: 404, message: 'models/gemini-0-nope-lite is not found' } } });
    }
    if (url.includes('/models/gemini-2.5-flash:')) {
      return route.fulfill({ status: 404, json: { error: { code: 404, message: 'This model models/gemini-2.5-flash is no longer available to new users. Please update your code to use models/gemini-3.8-flash for the latest features and improvements.' } } });
    }
    const body = JSON.parse(req.postData());
    const text = body.contents[0].parts.find(p => p.text)?.text || '';
    const images = body.contents[0].parts.filter(p => p.inline_data).length;
    const mimes = body.contents[0].parts.filter(p => p.inline_data).map(p => p.inline_data.mime_type);
    geminiCalls.push({ text, images, mimes, key: req.headers()['x-goog-api-key'], model: (url.match(/models\/([^:]+):/) || [])[1] });
    let out;
    if (text.includes('請把這段錄音逐字轉成文字')) {
      out = { transcript: '錄音轉出來的逐字稿：今天老師帶領大家學習感謝與尊重，並且分享了本週的領袖挑戰。' };
    } else if (text.includes('自己出題、自己回答')) {
      const lines = [...text.matchAll(/^(S\d+)：(.*)$/gm)];
      out = { results: lines.map(([, id, ans]) => ({ id, verdict: /不知道/.test(ans) ? '錯' : '對', reason: '自出題判斷' })) };
    } else if (text.includes('請判斷每位學生這一題')) {
      const lines = [...text.matchAll(/^(S\d+)：(.*)$/gm)];
      out = { results: lines.map(([, id, ans]) => ({
        id,
        verdict: /分類/.test(ans) ? '對' : /顏色/.test(ans) ? '錯' : '部分對',
        reason: /分類/.test(ans) ? '說出分類方法' : '方向對但不完整',
      })) };
    } else if (text.includes('整理「戶外踏查地點」的小幫手')) {
      const P = (name, dates, type, typeFromDoc, source, more = {}) => ({ name, dates, type, typeFromDoc, transport: 'unknown', season: 'unknown', theme: '', access: '', desc: '', source, quote: name, ...more });
      out = images
        ? { places: [P('照片裡的步道', ['2024-03-05'], 'outdoor', true, 'photo.jpg')], skipped: [] }
        : { places: [
          P('測試科學館', ['2021-09-28'], 'indoor', true, '110學年第一學季.pdf', { quote: '9/28 測試科學館（室內）' }),
          P('測試濕地公園', ['2021-10-05', '2021-10-06'], 'outdoor', false, '110學年第一學季.pdf'),
          P('測試天文台', [], 'indoor', true, '舊資料.zip › 未來地點.docx', { transport: '捷運', season: 'winter', access: '捷運 R5 站走 3 分鐘', desc: '看星星、天文課' }),
          P('AI亂編的地方', ['2021-11-02'], 'indoor', false, '110學年第一學季.pdf', { quote: '' }),
          P('愛河河堤', ['2023-02-21'], 'indoor', false, '舊資料.zip › 說明.txt'),
          P('測試博物館', ['2023-11-21'], 'indoor', true, '舊資料.zip › 說明.txt'),
          P('測試動物園', ['2026-03-10'], 'outdoor', false, '舊資料.zip › 行程.csv'),
        ], skipped: ['防災演練（校內）'] };
    } else if (text.includes('逐張看照片')) {
      out = { photos: [
        { index: 1, seen: '孩子們在書架前找書', highlights: ['用分類號找書'], uncertain: ['看不出是哪一區'], privacy: [] },
        { index: 2, seen: '大家在館外合照', highlights: [], uncertain: ['無'], privacy: ['可看見清楚正臉'] },
      ] };
    } else if (text.includes('週會逐字稿')) {
      // 第一次（上限 300）故意回太長；精簡那次（上限 < 300）回正常長度
      out = { letter: /一定要在 300 字以內/.test(text)
        ?'親愛的家長您好：\n\n' + '長'.repeat(320)
        : '親愛的家長您好：\n\n本週週會蓓禎老師帶領領袖們學習尊重：\n\n【成熟領袖的選擇：尊重每個人】\n小標一\n內容一\n\n小標二\n內容二\n\n讓我們一起成為祝福！\n\n【領袖挑戰：讚美行動】\n本週每天讚美一位同學。' };
    } else {
      out = {
        line_title: '城市裡的知識座標：走進高雄市總圖 🏙️📖',
        line_body: '爸爸媽媽，你知道圖書館藏著多少看世界的方式嗎？今天我們帶孩子造訪總圖！\n孩子們練習用分類號找書，也和3年2班的同學交換閱讀✨',
        home_questions: ['你今天用什麼方法找到想看的書？', '圖書館的書是怎麼分類的？'],
        fb_post: 'FB 貼文內容', ig_caption: 'IG 內容', ig_hashtags: ['戶外踏查', '#高雄市圖'],
        teaching_process: '・主題書區導覽\n・用分類號找書', class_connection: '連結到圖書分類概念',
        fact_check: [{ claim: '用分類號找書', source: '行程表' }],
      };
    }
    return route.fulfill({ json: { candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] } });
  });
}

async function makeJpeg(page, w, h, color) {
  const b64 = await page.evaluate(([w, h, color]) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d'); g.fillStyle = color; g.fillRect(0, 0, w, h);
    g.fillStyle = '#fff'; g.font = '200px sans-serif'; g.fillText('TEST', 100, 300);
    return c.toDataURL('image/jpeg', 0.95).split(',')[1];
  }, [w, h, color]);
  return Buffer.from(b64, 'base64');
}

async function pickRole(p, label) {
  await p.waitForSelector('text=今天要做什麼工作？');
  await p.click(`.role-card:has-text("${label}")`);
}

const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, permissions: ['clipboard-read', 'clipboard-write', 'microphone'] });
const page = await context.newPage();
const pageErrors = [];
page.on('pageerror', e => pageErrors.push(e.message));
let dialogYes = true; // 跳出「確定嗎？」時要按確定還是取消
page.on('dialog', d => (dialogYes ? d.accept() : d.dismiss()));
await mockGemini(page);
await mockPostman(page);
await page.goto(BASE);

await step('註冊老師 A 並登入', async () => {
  await page.fill('input[autocomplete=username]', 'teacherA@example.com');
  await page.fill('input[type=password]', 'secret123');
  await page.click('summary:has-text(\"第一次使用\")'); await page.click('button:has-text(\"建立這個帳號\")');
  await pickRole(page, '踏查、週會、發送');
  await page.waitForSelector('text=⚙️ 設定');
  assert.ok(await page.isVisible('text=本機試用模式'));
});

await step('評語小幫手：上方選單和選工作的畫面都有連結，開新分頁', async () => {
  const a = page.locator('.tabs a.ext:has-text("評語小幫手")');
  assert.ok(await a.isVisible());
  assert.match(await a.getAttribute('href'), /^https:\/\/script\.google\.com\/macros\/s\/.+\/exec$/);
  assert.equal(await a.getAttribute('target'), '_blank');
  await page.click('button:has-text("切換工作")');
  await page.waitForSelector('text=今天要做什麼工作？');
  assert.ok(await page.isVisible('a.role-card:has-text("評語小幫手")'));
  await pickRole(page, '踏查、週會、發送');
});

await step('密碼太短會被擋下', async () => {
  const p2 = await context.newPage();
  await p2.goto(BASE);
  // 同一個瀏覽器已登入，先登出
  if (await p2.isVisible('text=登出')) { await p2.click('text=登出'); }
  await p2.fill('input[autocomplete=username]', 'x@example.com');
  await p2.fill('input[type=password]', '123');
  await p2.click('summary:has-text(\"第一次使用\")'); await p2.click('button:has-text(\"建立這個帳號\")');
  await p2.waitForSelector('text=密碼太短');
  await p2.close();
  await page.reload();
  // 被另一頁登出了，重新登入
  if (await page.isVisible('text=老師登入')) {
    await page.fill('input[autocomplete=username]', 'teacherA@example.com');
    await page.fill('input[type=password]', 'secret123');
    await page.click('button:has-text("登入")');
  }
  await page.waitForSelector('text=⚙️ 設定');
});

await step('設定 Gemini 鑰匙並檢查', async () => {
  await page.click('.tabs >> text=⚙️ 設定');
  await page.fill('input[placeholder*="AI Studio"]', 'FAKE-KEY-123');
  await page.click('text=🔑 檢查鑰匙');
  await page.waitForSelector('text=鑰匙可以用');
  assert.equal(await page.inputValue('input[placeholder$="-lite"]'), 'gemini-3.8-flash-lite', '檢查鑰匙時自動找到較快的 lite 模型');
  // 讓「今天」剛好是學季第 2 週（雙週：1-3 / 4-6），測試才不會因為跑的日期不同而變
  const d = new Date(); d.setDate(d.getDate() - 7);
  const startISO = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  await page.fill('.card:has-text("發送時間") input[type=date]', startISO);
  await page.click('text=💾 儲存設定');
  await page.waitForSelector('text=設定已儲存');
});

await step('踏查：沒勾肖像同意前不能選照片', async () => {
  await page.click('.tabs >> text=🚌 踏查');
  assert.ok(await page.isDisabled('text=📷 選擇照片'));
});

let resized;
await step('踏查：照片上傳前自動縮小（4000x3000 → 長邊 1280）', async () => {
  await page.fill('input[placeholder*="高雄市立圖書館"]', '高雄市立圖書館總館');
  await page.fill('textarea[placeholder*="行程表、學習單的文字"]', '09:30 主題書區導覽\n10:30 用分類號找書、交換閱讀');
  await page.check('text=我確認：要上傳的照片裡');
  const big = await makeJpeg(page, 4000, 3000, '#2a6');
  const small = await makeJpeg(page, 800, 600, '#a62');
  await page.setInputFiles('input[type=file][accept="image/*"]', [
    { name: 'a.jpg', mimeType: 'image/jpeg', buffer: big },
    { name: 'b.jpg', mimeType: 'image/jpeg', buffer: small },
  ]);
  await page.waitForSelector('.photo >> nth=1');
  resized = await page.$$eval('.photo img', imgs => imgs.map(i => [i.naturalWidth, i.naturalHeight]));
  assert.deepEqual(resized[0], [1280, 960]);
  assert.deepEqual(resized[1], [800, 600]);
});

await step('踏查：照片沒核對前不能產生文案', async () => {
  assert.ok(await page.isDisabled('text=✨ 產生文案'));
});

await step('踏查：AI 列出每張照片看到什麼／不確定的地方／個資提醒', async () => {
  await page.click('text=🔍 請 AI 看照片');
  await page.waitForSelector('text=照片 2', { state: 'visible' });
  await page.waitForSelector('text=個資提醒：可看見清楚正臉');
  const vals = await page.locator('.review textarea').evaluateAll(els => els.map(e => e.value));
  assert.ok(vals.includes('孩子們在書架前找書'), '看到了什麼');
  assert.ok(vals.includes('看不出是哪一區'), '不確定的地方');
  const last = geminiCalls.at(-1);
  assert.equal(last.images, 2, '應該送出 2 張照片');
  assert.equal(last.key, 'FAKE-KEY-123');
  assert.ok(last.text.includes('不可以辨認'), '提示詞要包含不可認人');
});

await step('踏查：老師核對後打勾才解鎖', async () => {
  await page.locator('.review textarea').first().fill('孩子們在書架前用分類號找書');
  await page.check('text=我已經核對過每張照片的描述');
  assert.ok(!(await page.isDisabled('text=✨ 產生文案')));
});

await step('踏查：問卷連結＋自動問卷標題', async () => {
  await page.fill('input[type=url] >> nth=0', 'https://forms.gle/AAA');
  await page.fill('input[type=url] >> nth=1', 'https://forms.gle/BBB');
  const titles = await page.textContent('.bubble');
  assert.ok(/戶外踏查小小孩問卷_高雄市立圖書館總館/.test(titles));
  assert.ok(/^\d{3}\/\d{1,2}\/\d{1,2}戶外踏查小小孩問卷_/.test(titles), titles);
});

await step('踏查：產生四種版本＋問卷題目', async () => {
  const nCalls = geminiCalls.length;
  await page.click('text=✨ 產生文案');
  await page.waitForSelector('text=📝 教學紀錄', { timeout: 10000 });
  assert.equal(geminiCalls.length - nCalls, 4, '5 種版本分成 4 組同時請 AI 寫：家長+問卷、FB、IG、教學紀錄');
  const wants = geminiCalls.slice(nCalls).map(c => /line_body/.test(c.text) ? 'line' : /fb_post/.test(c.text) ? 'fb' : /ig_caption/.test(c.text) ? 'ig' : /teaching_process/.test(c.text) ? 'record' : '?').sort();
  assert.deepEqual(wants, ['fb', 'ig', 'line', 'record']);
  const fbCall = geminiCalls.slice(nCalls).find(c => /fb_post/.test(c.text));
  assert.ok(!/ig_caption|teaching_process|line_body/.test(fbCall.text), 'FB 那一組只帶自己的寫法說明');
  const last = geminiCalls.at(-1);
  assert.ok(!last.text.includes('學習主題庫'), '不再使用學習主題庫');
  assert.ok(last.text.includes('孩子們在書架前用分類號找書'), '提示詞用老師核對過的描述');
});

const outText = async (title) => page.locator('.output-block', { hasText: title }).locator('textarea').inputValue();

await step('同時生成：其中一種失敗，其他的保留並提醒；再按一次就全部補齊', async () => {
  let failFb = true;
  await page.route('https://generativelanguage.googleapis.com/**', async route => {
    if (failFb && route.request().method() === 'POST' && /fb_post（Facebook/.test(route.request().postData() || '')) {
      return route.fulfill({ status: 400, json: { error: { code: 400, message: 'bad request for test' } } });
    }
    return route.fallback();
  });
  await page.click('button:has-text("✨ 產生文案")');
  await page.waitForSelector('text=這幾個沒有寫成功：Facebook', { timeout: 15000 });
  assert.ok((await outText('家長群組溫馨回顧')).startsWith('【戶外踏查】'), '成功的那些要保留');
  assert.ok((await outText('Instagram 貼文')).includes('#戶外踏查'));
  failFb = false;
  const before = geminiCalls.length;
  await page.click('button:has-text("✨ 產生文案")');
  await page.waitForFunction(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.includes('產生文案')); return b && !b.disabled && b.textContent.trim() === '✨ 產生文案'; });
  assert.equal(geminiCalls.length - before, 4, '再按一次，4 組都重新寫');
  assert.ok((await outText('Facebook 貼文')).length > 0, '再按一次之後 FB 也有了');
  assert.ok(!(await page.isVisible('text=這幾個沒有寫成功')));
});

await step('⚡ 快速模式：勾起來後文案用 lite 模型寫，選擇會被記住', async () => {
  await page.check('text=⚡ 快速模式');
  const before = geminiCalls.length;
  await page.click('button:has-text("✨ 產生文案")');
  await page.waitForFunction(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.includes('產生文案')); return b && !b.disabled && b.textContent.trim() === '✨ 產生文案'; });
  const models = geminiCalls.slice(before).map(c => c.model);
  assert.equal(models.length, 4);
  assert.ok(models.every(m => m === 'gemini-3.8-flash-lite'), '全部用快速模型：' + models);
  await page.click('.tabs >> text=⚙️ 設定');
  await page.click('.tabs >> text=🚌 踏查');
  assert.ok(await page.isChecked('text=⚡ 快速模式'), '下次打開還是勾著');
});

await step('⚡ 快速模式：快速模型找不到時，自動改用一般模型，也不會改掉一般模型的設定', async () => {
  await page.click('.tabs >> text=⚙️ 設定');
  await page.fill('input[placeholder$="-lite"]', 'gemini-0-nope-lite');
  await page.click('text=💾 儲存設定');
  await page.waitForSelector('text=設定已儲存');
  await page.click('.tabs >> text=🚌 踏查');
  const before = geminiCalls.length;
  await page.click('button:has-text("✨ 產生文案")');
  await page.waitForSelector('text=找不到快速模型「gemini-0-nope-lite」');
  await page.waitForFunction(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.includes('產生文案')); return b && !b.disabled && b.textContent.trim() === '✨ 產生文案'; });
  assert.ok(geminiCalls.slice(before).some(c => c.model === 'gemini-3.8-flash'), '改用一般模型');
  assert.ok((await outText('家長群組溫馨回顧')).startsWith('【戶外踏查】'), '文案照樣有產生');
  await page.click('.tabs >> text=⚙️ 設定');
  assert.equal(await page.inputValue('input[list=modelList] >> nth=0'), 'gemini-3.8-flash', '一般模型的設定沒有被改掉');
  // 恢復：關掉快速模式，讓後面的測試照舊
  await page.fill('input[placeholder$="-lite"]', 'gemini-3.8-flash-lite');
  await page.click('text=💾 儲存設定');
  await page.click('.tabs >> text=🚌 踏查');
  await page.uncheck('text=⚡ 快速模式');
});

await step('LINE 版：照範本格式、附問卷連結和 12 點提醒', async () => {
  const t = await outText('家長群組溫馨回顧');
  assert.ok(t.startsWith('【戶外踏查】\n城市裡的知識座標'), t);
  assert.ok(t.includes('小小孩問卷（1-3年級）：\nhttps://forms.gle/AAA'), t);
  assert.ok(t.includes('大孩子問卷（4-6年級）：\nhttps://forms.gle/BBB'), t);
  assert.ok(t.trim().endsWith('✨✨請提醒孩子們今天晚上12點前要送出問卷喔！'));
  assert.ok(!t.includes('回家可以問問孩子'), '預設回家問題不放 LINE');
});

await step('問卷區塊：有標題和回家可以問孩子的問題', async () => {
  const t = await outText('問卷標題＋題目');
  assert.ok(t.includes('戶外踏查大孩子問卷_高雄市立圖書館總館'));
  assert.ok(t.includes('1. 你今天用什麼方法找到想看的書？'));
});

await step('IG：hashtag 有 # 而且不重複 #', async () => {
  const t = await outText('Instagram 貼文');
  assert.ok(t.includes('#戶外踏查 #高雄市圖'));
});

await step('教學紀錄：有日期地點、學習重點、活動過程，教學省思留空', async () => {
  const t = await outText('📝 教學紀錄');
  assert.ok(t.includes('地點：高雄市立圖書館總館'));
  assert.ok(t.includes('學習重點：連結到圖書分類概念'));
  assert.ok(t.includes('・用分類號找書'));
  assert.ok(/教學省思：\s*$/.test(t), '教學省思後面要是空的');
});

await step('個資檢查：抓到「3年2班」', async () => {
  const blk = page.locator('.output-block', { hasText: '家長群組溫馨回顧' });
  await blk.locator('text=像是班級').waitFor();
});

await step('個資檢查：輸入學生名字（不儲存）也會抓', async () => {
  const blk = page.locator('.output-block', { hasText: 'Facebook 貼文' });
  await blk.locator('textarea').fill('今天王小明表現很好');
  await page.fill('input[placeholder*="王小明"]', '王小明');
  await blk.locator('text=出現了你輸入的學生名字').waitFor();
  await blk.locator('textarea').fill('FB 貼文內容');
});

await step('檢查清單：沒全勾前 LINE/FB/IG 不能複製，教學紀錄可以', async () => {
  const lineBtn = page.locator('.output-block', { hasText: '家長群組溫馨回顧' }).locator('button:has-text("一鍵複製")');
  const recBtn = page.locator('.output-block', { hasText: '📝 教學紀錄' }).locator('button:has-text("一鍵複製")');
  assert.ok(await lineBtn.isDisabled());
  assert.ok(!(await recBtn.isDisabled()));
  const boxes = page.locator('.checklist input[type=checkbox]');
  for (let i = 0; i < 3; i++) await boxes.nth(i).check();
  assert.ok(await lineBtn.isDisabled(), '只勾 3 項還不能複製');
  await boxes.nth(3).check();
  assert.ok(!(await lineBtn.isDisabled()));
});

await step('一鍵複製：剪貼簿真的拿到文字', async () => {
  await page.locator('.output-block', { hasText: '家長群組溫馨回顧' }).locator('button:has-text("一鍵複製")').click();
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(clip.startsWith('【戶外踏查】'));
});

await step('照片不會被存進資料庫', async () => {
  const dump = await page.evaluate(() => JSON.stringify(Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)]))));
  assert.ok(dump.includes('高雄市立圖書館總館'), '踏查文字有存');
  assert.ok(!dump.includes('data:image'), '不能有照片');
  assert.ok(!dump.includes('base64'), '不能有照片 base64');
  assert.ok(!dump.includes('王小明'), '檢查用的學生名字不能存');
});

if (SHOTS) {
  await page.screenshot({ path: `${SHOTS}/desktop-trip.png`, fullPage: true });
}

await step('週會錄音：預設藏起來；在設定打開才會出現', async () => {
  await page.click('.tabs >> text=⛪ 週會');
  await page.waitForSelector('textarea[placeholder*="逐字稿"]');
  assert.ok(!(await page.isVisible('text=錄音轉逐字稿')), '預設不顯示');
  await page.click('.tabs >> text=⚙️ 設定');
  await page.check('label:has-text("錄音轉逐字稿") input');
  await page.click('text=💾 儲存設定');
  await page.waitForSelector('text=設定已儲存');
  await page.click('.tabs >> text=⛪ 週會');
  await page.waitForSelector('text=🎙️ 錄音轉逐字稿');
});

await step('週會錄音：要先勾同意才能錄；錄音→轉成文字→放進逐字稿欄（錄音不存檔）', async () => {
  await page.click('.tabs >> text=⛪ 週會');
  await page.fill('textarea[placeholder*="逐字稿"]', '');
  assert.ok(await page.isDisabled('button:has-text("開始錄音")'), '沒勾同意前不能錄');
  assert.ok(await page.isDisabled('button:has-text("上傳錄音檔")'));
  await page.check('text=我確認可以把這段錄音傳給 Google 轉成文字');
  const before = geminiCalls.length;
  await page.click('button:has-text("開始錄音")');
  await page.waitForSelector('text=錄音中');
  await page.waitForTimeout(2500);
  await page.click('button:has-text("停止並轉成文字")');
  await page.waitForSelector('text=已轉成文字，放進下面的逐字稿欄');
  const call = geminiCalls[before];
  assert.ok(call.mimes[0]?.startsWith('audio/'), '送出去的是聲音：' + call.mimes);
  assert.ok(!call.mimes[0].includes(';'), 'mime 不能帶 codecs');
  assert.ok(call.text.includes('某位同學'), '提示詞要求學生名字改成「某位同學」');
  assert.ok((await page.inputValue('textarea[placeholder*="逐字稿"]')).includes('錄音轉出來的逐字稿'));
  const dump = await page.evaluate(() => JSON.stringify(localStorage));
  assert.ok(!dump.includes('base64') && !dump.includes('audio/'), '錄音不能被存起來');
});

await step('週會錄音：上傳音檔（mp3）會接在逐字稿後面；太大會擋下、不送出', async () => {
  const before = geminiCalls.length;
  await page.setInputFiles('input[type=file][accept*="audio"]', { name: '週會.mp3', mimeType: 'audio/mpeg', buffer: Buffer.alloc(2000, 1) });
  await page.waitForSelector('text=已轉成文字', { state: 'attached' });
  await page.waitForFunction(n => true, 0);
  await page.waitForTimeout(300);
  assert.equal(geminiCalls.length - before, 1);
  assert.equal(geminiCalls.at(-1).mimes[0], 'audio/mpeg');
  const t = await page.inputValue('textarea[placeholder*="逐字稿"]');
  assert.equal(t.split('錄音轉出來的逐字稿').length - 1, 2, '兩段都在');
  const b2 = geminiCalls.length;
  await page.setInputFiles('input[type=file][accept*="audio"]', { name: '太長.mp3', mimeType: 'audio/mpeg', buffer: Buffer.alloc(15 * 1024 * 1024, 1) });
  await page.waitForSelector('text=錄音檔太大了');
  assert.equal(geminiCalls.length, b2, '太大的不能送出去');
  await page.setInputFiles('input[type=file][accept*="audio"]', { name: '不明檔案.xyz', mimeType: 'application/octet-stream', buffer: Buffer.alloc(100, 1) });
  await page.waitForSelector('text=看不出是什麼聲音格式');
  assert.equal(geminiCalls.length, b2);
});

await step('週會錄音：沒有麥克風權限時，給白話說明', async () => {
  const ctxNo = await browser.newContext({ viewport: { width: 1000, height: 800 } }); // 沒有給 microphone 權限
  const pn = await ctxNo.newPage();
  await pn.addInitScript(() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' })); });
  await mockGemini(pn);
  await pn.goto(BASE);
  await pn.fill('input[autocomplete=username]', 'mic@example.com');
  await pn.fill('input[type=password]', 'secret123');
  await pn.click('summary:has-text("第一次使用")'); await pn.click('button:has-text("建立這個帳號")');
  await pickRole(pn, '踏查、週會、發送');
  await pn.click('.tabs >> text=⚙️ 設定');
  await pn.check('label:has-text("錄音轉逐字稿") input');
  await pn.click('text=💾 儲存設定');
  await pn.waitForSelector('text=設定已儲存');
  await pn.click('.tabs >> text=⛪ 週會');
  await pn.check('text=我確認可以把這段錄音傳給 Google 轉成文字');
  await pn.click('button:has-text("開始錄音")');
  await pn.waitForSelector('text=沒有麥克風權限');
  assert.ok(await pn.isVisible('button:has-text("開始錄音")'), '失敗後按鈕還在，可以再試');
  await ctxNo.close();
});

await step('週會：超過 300 字會自動再精簡一次', async () => {
  await page.click('.tabs >> text=⛪ 週會');
  await page.fill('textarea[placeholder*="逐字稿"]', '今天我們要談尊重。'.repeat(20));
  const before = geminiCalls.length;
  await page.click('text=✨ 整理成家長信');
  await page.waitForSelector('text=💌 週會家長信');
  const t = await outText('週會家長信');
  assert.ok(t.startsWith('親愛的家長您好'));
  assert.ok(t.includes('【領袖挑戰'));
  assert.equal(geminiCalls.length - before, 2, '應該呼叫兩次（第二次精簡）');
  const counter = await page.locator('.output-block .counter').textContent();
  assert.ok(/\/ 300 字/.test(counter));
  assert.ok(!(await page.locator('.output-block .counter').getAttribute('class')).includes('over'));
});

await step('本週發送：順序是 週會 → 踏查 → 照片，有後台連結', async () => {
  await page.click('.tabs >> text=📤 本週發送');
  const titles = await page.locator('.output-block h3').allTextContents();
  assert.ok(titles[0].includes('週會'));
  assert.ok(titles[1].includes('踏查'));
  assert.ok(titles[2].includes('照片'));
  assert.ok(await page.isVisible('a[href="https://manager.line.biz/"]'));
  assert.ok(await page.isVisible('a[href="https://business.facebook.com/latest/home"]'));
  assert.ok(await page.isDisabled('text=📋 依順序全部複製'));
});

await step('紀錄：可以重新打開舊的踏查', async () => {
  await page.click('.tabs >> text=🗂️ 紀錄');
  await page.locator('.list-item', { hasText: '高雄市立圖書館總館' }).locator('text=打開').click();
  await page.waitForSelector('text=正在編輯');
  assert.equal(await page.inputValue('input[placeholder*="高雄市立圖書館"]'), '高雄市立圖書館總館');
});

await step('本週發送：顯示每週二 17:00 發送時間', async () => {
  await page.click('.tabs >> text=📤 本週發送');
  const t = await page.textContent('.schedule');
  assert.ok(/本週發送時間：\d+\/\d+（二）17:00/.test(t), t);
});

await step('自動發送：還沒設定郵差時，只能一鍵複製，確認按鈕不能按', async () => {
  assert.ok(await page.isVisible('text=還沒設定郵差'));
  assert.ok(await page.locator('button:has-text("自動發送")').first().isDisabled());
});

await step('設定：貼上郵差網址和密碼；密碼錯會說明，對了會顯示 LINE 額度和 FB 粉專（不發文）', async () => {
  await page.click('.tabs >> text=⚙️ 設定');
  await page.fill('input[placeholder*="script.google.com"]', POSTMAN_URL);
  await page.fill('input[placeholder*="SECRET"]', 'wrong');
  await page.click('button:has-text("檢查郵差")');
  await page.waitForSelector('text=郵差密碼不對');
  await page.fill('input[placeholder*="SECRET"]', fakePostman.secret);
  await page.click('button:has-text("檢查郵差")');
  await page.waitForSelector('text=郵差有回應，密碼正確');
  const t = await page.textContent('main');
  assert.ok(t.includes('測試官方帳號') && t.includes('已用 120 / 3000 則') && t.includes('約 108 位好友') && t.includes('測試粉專'), t);
  assert.ok(t.includes('📸 IG：✅ @test_ig') && t.includes('雲端硬碟（暫存照片）：✅'), t);
  assert.ok(!fakePostman.posts.length, '檢查時不可以送東西給郵差');
  await page.click('text=💾 儲存設定');
  await page.waitForSelector('text=設定已儲存');
});

await step('自動發送：勾完 4 項才能按確認；按了交給郵差，排在週二 17:00，狀態顯示「已排好」', async () => {
  await page.click('.tabs >> text=📤 本週發送');
  await page.waitForSelector('text=郵差那裡目前沒有排好的發送');
  const go = page.locator('button:has-text("自動發送")').first();
  assert.ok(await go.isDisabled());
  const boxes = page.locator('.checklist input[type=checkbox]');
  for (let i = 0; i < await boxes.count(); i++) await boxes.nth(i).check();
  assert.ok(await go.isEnabled());
  // 這一步先只發文字：IG 一定要有照片，所以先取消勾選 IG（下一步再測照片）
  const igCb = page.locator('label:has-text("發到 IG") input');
  if (await igCb.isChecked()) await igCb.uncheck();
  // 老師在發送前改了一個字，郵差要收到改過的版本
  const ta = page.locator('.output-block textarea').first();
  await ta.fill((await ta.inputValue()) + '（老師改過）');
  await go.click();
  await page.waitForSelector('text=已排好，時間到會自動發送');
  const p = fakePostman.posts.at(-1);
  assert.equal(p.action, 'schedule');
  assert.equal(p.secret, fakePostman.secret);
  assert.equal(p.job.line.length, 2, '週會＋踏查兩個泡泡');
  assert.ok(p.job.line[0].endsWith('（老師改過）'));
  assert.ok(p.job.fb.length > 0, 'FB 貼文');
  assert.equal(p.job.ig, '', '沒勾 IG 就不發');
  assert.equal(p.job.photos.length, 0, '沒有照片');
  const d = new Date(p.job.sendAt);
  assert.deepEqual([d.getDay(), d.getHours(), d.getMinutes()], [2, 17, 0], '週二 17:00');
  assert.ok(d > new Date() && d - new Date() <= 7 * 86400000, '下一個週二 17:00（今天已經過了就排下週）');
});

await step('自動發送：可以取消；失敗時可以重送', async () => {
  await page.click('button:has-text("取消這次發送")');
  await page.waitForSelector('text=已取消');
  assert.equal(fakePostman.posts.at(-1).action, 'cancel');
  fakePostman.job = { ...fakePostman.job, status: 'partial', sentAt: 1, results: { line: { ok: true, msg: '發給所有好友，2 個泡泡' }, fb: { ok: false, msg: 'FB 鑰匙（粉專存取權杖）過期或不對' } } };
  await page.click('button:has-text("重新整理狀態")');
  await page.waitForSelector('text=只有一部分發送成功');
  assert.ok((await page.textContent('main')).includes('FB 鑰匙（粉專存取權杖）過期'));
  await page.click('button:has-text("重送失敗的部分")');
  await page.waitForSelector('text=✅ 已發送');
  assert.equal(fakePostman.posts.at(-1).action, 'retry');
});

await step('自動發送：這週時間過了，可以按「現在馬上發送」補發（會再問一次）', async () => {
  const now = page.locator('button:has-text("現在馬上發送")');
  if (!(await now.count())) return; // 今天還沒過週二 17:00 就沒有這個按鈕
  const t0 = Date.now();
  await now.click();
  await page.waitForSelector('text=已排好，時間到會自動發送');
  const p = fakePostman.posts.at(-1);
  assert.equal(p.action, 'schedule');
  assert.ok(Math.abs(p.job.sendAt - t0) < 60000, '現在就發');
});

await step('自動發送 IG：沒選照片會擋下；選照片（太長太寬的自動裁成 IG 能收的比例、可以換順序）→ 交給郵差，FB 也附照片', async () => {
  const card = page.locator('.card:has(h2:has-text("確認後自動發送"))');
  const igCb = card.locator('label:has-text("發到 IG") input');
  assert.ok(await igCb.isEnabled(), '這次踏查有 IG 文案');
  await igCb.check();
  const go = card.locator('button:has-text("自動發送")').first();
  const before = fakePostman.posts.length;
  await go.click();
  await page.waitForSelector('text=IG 一定要有照片：請在「📷 照片」選');
  assert.equal(fakePostman.posts.length, before, '沒照片不可以送給郵差');
  const tall = await makeJpeg(page, 600, 1500, '#36c');  // 太高：裁成 4:5
  const wide = await makeJpeg(page, 3000, 1000, '#c63'); // 太寬：裁成 1.9:1，長邊 1440
  await card.locator('input[type=file]').setInputFiles([
    { name: 'tall.jpg', mimeType: 'image/jpeg', buffer: tall },
    { name: 'wide.jpg', mimeType: 'image/jpeg', buffer: wide },
  ]);
  await card.locator('.photo >> nth=1').waitFor();
  const info = await card.textContent();
  assert.ok(info.includes('已選 2 張') && info.includes('（已裁切）'), info);
  assert.ok(!info.includes('IG 一定要有照片：請在'), '選了照片，紅字提醒要消失');
  if (SHOTS) await card.screenshot({ path: `${SHOTS}/auto-send-ig.png` });
  // ⬅ 換順序：寬的變第 1 張（IG 用第 1 張決定形狀）
  await card.locator('.photo').nth(1).locator('button:has-text("⬅")').click();
  await go.click();
  await page.waitForSelector('text=照片 2 張');
  const p = fakePostman.posts.at(-1);
  assert.equal(p.action, 'schedule');
  assert.ok(p.job.ig.length > 0, 'IG 文案');
  assert.equal(p.job.photos.length, 2);
  assert.equal(p.job.fbPhotos, true, 'FB 也附照片');
  assert.ok(p.job.photos.every(x => x.mime === 'image/jpeg' && x.data.length > 100));
  const dims = await page.evaluate(list => Promise.all(list.map(b64 => new Promise(res => {
    const i = new Image(); i.onload = () => res([i.naturalWidth, i.naturalHeight]); i.src = `data:image/jpeg;base64,${b64}`;
  }))), p.job.photos.map(x => x.data));
  const [[w1, h1], [w2, h2]] = dims;
  assert.ok(w1 === 1440 && w1 / h1 <= 1.91 && w1 / h1 >= 1.85, `寬的照片變第 1 張：${dims[0]}`);
  assert.ok(w2 / h2 >= 0.8 && w2 / h2 <= 0.81, `直的照片裁成 4:5：${dims[1]}`);
  // 只勾 FB、不附照片 → 不送照片
  await igCb.uncheck();
  await card.locator('label:has-text("FB 也附上") input').uncheck();
  const n = fakePostman.posts.length;
  await go.click();
  for (let i = 0; i < 100 && fakePostman.posts.length <= n; i++) await page.waitForTimeout(100);
  await page.waitForFunction(() => !document.querySelector('.spinner'));
  const q = fakePostman.posts.at(-1);
  assert.equal(q.job.photos.length, 0, '沒有要用照片就不送照片');
  assert.equal(q.job.fbPhotos, false);
  await card.locator('label:has-text("FB 也附上") input').check();
});

await step('自動發送：發送中會自動更新；發完顯示 FB／IG 貼文連結和「照片已刪掉」', async () => {
  fakePostman.job = { ...fakePostman.job, status: 'sending' };
  await page.click('button:has-text("重新整理狀態")');
  await page.waitForSelector('text=📮 發送中');
  fakePostman.job = { ...fakePostman.job, status: 'sent', sentAt: Date.now(), photosNote: '暫存的照片已經刪掉了。', results: {
    line: { ok: true, msg: '發給所有好友，2 個泡泡' },
    fb: { ok: true, msg: 'FB 粉專已發文（2 張照片）', url: 'https://www.facebook.com/123_999' },
    ig: { ok: true, msg: 'IG 已發文（2 張照片）', url: 'https://www.instagram.com/p/abc/' } } };
  await page.waitForSelector('text=✅ 已發送', { timeout: 8000 }); // 沒有按按鈕，自己更新
  assert.ok(await page.isVisible('a[href="https://www.instagram.com/p/abc/"]'));
  assert.ok(await page.isVisible('a[href="https://www.facebook.com/123_999"]'));
  assert.ok(await page.isVisible('text=暫存的照片已經刪掉了'));
});

await step('自動發送：可以直接用踏查頁選過的照片（不用再選一次）', async () => {
  await page.click('.tabs >> text=🚌 踏查');
  await page.check('text=我確認：要上傳的照片裡');
  await page.setInputFiles('input[type=file][accept="image/*"]', { name: 'c.jpg', mimeType: 'image/jpeg', buffer: await makeJpeg(page, 1600, 1200, '#693') });
  await page.waitForSelector('.photo');
  await page.click('.tabs >> text=📤 本週發送');
  const card = page.locator('.card:has(h2:has-text("確認後自動發送"))');
  await card.locator('button:has-text("用踏查頁選的照片（1 張）")').click();
  await card.locator('.photo').first().waitFor();
  assert.equal(await card.locator('.photo').count(), 1);
  assert.ok(!(await card.locator('button:has-text("用踏查頁選的照片")').isVisible()), '已經有照片就不再顯示');
});

await step('問卷檢查：找出未交、遲交、重複、打錯字，並批改答案', async () => {
  await page.click('.tabs >> text=📊 問卷檢查');
  await page.fill('input[type=date]', '2026-11-17');
  await page.fill('textarea', '3年級,王小明\n3年級,陳小華\n4年級,林大同');
  const csv = '時間戳記,分數,你的名字,圖書館的書用什麼分類？,你最喜歡哪一區？\n'
    + '2026/11/17 下午 8:05:12,1 / 1,王小明,中國圖書分類法,兒童區\n'
    + '2026/11/18 上午 12:30:00,0 / 1,陳 小華,依顏色,漫畫區\n'
    + '2026/11/17 下午 9:00:00,1 / 1,王小明,中國圖書分類法,兒童區\n'
    + '2026/11/17 下午 9:10:00,1 / 1,林大童,中國圖書分類法,期刊區\n';
  await page.setInputFiles('input[type=file][accept*=csv]', { name: '3-8年級.csv', mimeType: 'text/csv', buffer: Buffer.from('﻿' + csv) });
  await page.waitForSelector('text=共 4 筆回覆');
  const sum = await page.textContent('.bubble');
  assert.ok(sum.includes('未交（1）') && sum.includes('・4年級：林大同'), sum);
  assert.ok(sum.includes('遲交（1）：陳 小華'), sum);
  assert.ok(await page.isVisible('text=交了 2 次'));
  assert.ok(await page.isVisible('text=林大童'));
  assert.ok(await page.isVisible('text=名字對不到名單'));
  assert.ok(await page.isVisible('td:has-text("表單：1/1")'));
  // 自己設定正確答案（這份是 3-8 年級＝大孩子，預設老師自己批改；這裡測「填答案自動比對」，先改成可以用 AI）
  await page.uncheck('label:has-text("這份不用 AI") input');
  await page.click('text=設定正確答案');
  await page.fill('input[placeholder*="正確答案"] >> nth=0', '中國圖書分類法');
  await page.press('input[placeholder*="正確答案"] >> nth=0', 'Tab');
  // 填完一題不會馬上批改、也不會收起來，還可以繼續填下一題
  assert.ok(await page.isVisible('input[placeholder*="正確答案"] >> nth=1'), '填完第 1 題，第 2 題還看得到');
  assert.ok(await page.isVisible('text=答案改過了，還沒批改'));
  assert.ok(!(await page.isVisible('td:has-text("批改：0/1")')), '還沒按按鈕，不能先批改');
  await page.click('button:has-text("答案填好了，開始批改")');
  await page.waitForSelector('td:has-text("批改：0/1")');
  assert.ok(await page.isVisible('input[placeholder*="正確答案"] >> nth=0'), '批改後，設定答案那一區還是打開的');
  await page.waitForSelector('text=2/3（67%）');
  const dump = await page.evaluate(() => JSON.stringify(localStorage));
  assert.ok(!dump.includes('林大同') && !dump.includes('陳小華'), '名單不能被儲存');
});

await step('名單：上傳 Excel（姓名／年級／班別、有空白列、班別前有空格）', async () => {
  if (!FAKE_ROSTER) throw new Error('沒有提供測試用名單檔');
  await page.setInputFiles('input[type=file][accept*=xlsx][accept*=txt]', FAKE_ROSTER);
  await page.waitForSelector('text=讀到 4 位學生');
  const info = await page.textContent('text=讀到 4 位學生');
  assert.ok(info.includes('快樂兔 2 人') && info.includes('智慧鹿 1 人') && info.includes('勇氣虎 1 人'), info);
  assert.ok(info.includes('還沒記住'));
  const sum = await page.textContent('.bubble');
  assert.ok(sum.includes('未交（4）'), sum);
  assert.ok(sum.includes('・1年級 快樂兔：測試甲、測試乙'), sum);
  assert.ok(sum.includes('・3年級 智慧鹿：測試丙'), sum);
});

await step('名單：貼上「姓名 年級 班別」格式也讀得對（名字不會變成班別）', async () => {
  await page.fill('textarea', '姓名\t年級\t班別\n測試戊\t2\t恩典鷹');
  const info = await page.textContent('text=讀到 1 位學生');
  assert.ok(info.includes('恩典鷹 1 人'), info);
  const sum = await page.textContent('.bubble');
  assert.ok(sum.includes('・2年級 恩典鷹：測試戊'), sum);
});

await step('名單：按「記住」後重新整理會自動載入；按「清除」就不見', async () => {
  await page.setInputFiles('input[type=file][accept*=xlsx][accept*=txt]', FAKE_ROSTER);
  await page.waitForSelector('text=讀到 4 位學生');
  await page.click('text=💾 記住這份名單');
  await page.waitForSelector('text=✅ 已記住');
  await page.reload();
  await page.click('.tabs >> text=📊 問卷檢查');
  await page.waitForSelector('text=讀到 4 位學生');
  assert.ok(await page.isVisible('text=✅ 已記住'));
  await page.click('text=🗑️ 清除記住的名單');
  await page.waitForSelector('text=已清除記住的名單');
  await page.reload();
  await page.click('.tabs >> text=📊 問卷檢查');
  assert.equal(await page.inputValue('textarea'), '');
  const dump = await page.evaluate(() => JSON.stringify(localStorage));
  assert.ok(!dump.includes('測試甲'), '清除後不能還留著名單');
});

await step('設定：可以改保留天數和發送時間', async () => {
  await page.click('.tabs >> text=⚙️ 設定');
  assert.equal(await page.inputValue('input[type=time]'), '17:00');
  await page.selectOption('select >> nth=1', '14');
  await page.click('text=💾 儲存設定');
  await page.waitForSelector('text=設定已儲存');
  await page.selectOption('select >> nth=1', '7');
  await page.click('text=💾 儲存設定');
});

await step('清容量：超過 7 天的紀錄登入時自動刪除，新的保留', async () => {
  await page.evaluate(() => {
    const s = JSON.parse(localStorage.getItem('tripapp:v1:session'));
    const k = `tripapp:v1:data:${s.uid}:trips`;
    const items = JSON.parse(localStorage.getItem(k) || '[]');
    items.push({ id: 'old1', date: '2026-11-01', place: '很久以前的美術館', createdAt: Date.now() - 8 * 86400000, updatedAt: Date.now() - 8 * 86400000 });
    localStorage.setItem(k, JSON.stringify(items));
  });
  await page.reload();
  await page.waitForSelector('text=已自動清除 1 筆');
  await page.click('.tabs >> text=🗂️ 紀錄');
  assert.ok(!(await page.isVisible('text=很久以前的美術館')));
  assert.ok(await page.isVisible('text=高雄市立圖書館總館'));
  assert.ok(await page.isVisible('text=自動刪除）'));
});

await step('模型下架：檢查鑰匙時自動換成最新的 flash', async () => {
  await page.click('.tabs >> text=⚙️ 設定');
  await page.fill('input[list=modelList]', 'gemini-2.5-flash');
  await page.click('text=🔑 檢查鑰匙');
  await page.waitForSelector('text=已自動換成「gemini-3.8-flash」');
  assert.equal(await page.inputValue('input[list=modelList]'), 'gemini-3.8-flash');
});

await step('模型下架：產生文案時自動改用 Google 建議的新模型並存起來', async () => {
  await page.fill('input[list=modelList]', 'gemini-2.5-flash');
  await page.click('text=💾 儲存設定');
  await page.waitForSelector('text=設定已儲存');
  await page.click('.tabs >> text=⛪ 週會');
  await page.fill('textarea[placeholder*="逐字稿"]', '今天我們要談尊重。'.repeat(20));
  await page.click('text=✨ 整理成家長信');
  await page.waitForSelector('text=💌 週會家長信');
  await page.click('.tabs >> text=⚙️ 設定');
  assert.equal(await page.inputValue('input[list=modelList]'), 'gemini-3.8-flash');
});

await step('共用帳號：按「切換工作」改成批改 1-2 年級，只看到答案批改', async () => {
  await page.click('text=🔄 切換工作');
  await pickRole(page, '批改小小孩問卷');
  await page.waitForSelector('h1:has-text("📝 小小孩問卷答案批改")');
  assert.deepEqual(await page.locator('.tabs button').allTextContents(), ['📝 答案批改', '📋 本週名單']);
  assert.ok(await page.isVisible('#who >> text=批改小小孩問卷'));
  assert.ok(!(await page.isVisible('text=還沒設定 AI 鑰匙')), '同一個帳號，鑰匙已經有了');
});

await step('共用帳號：同一台電腦開新分頁，不用再登入，但要重新選工作', async () => {
  const p3 = await context.newPage();
  await p3.goto(BASE);
  await p3.waitForSelector('text=今天要做什麼工作？');
  assert.ok(!(await p3.isVisible('text=老師登入')), '不用再登入');
  await p3.close();
});

await step('批改老師：AI 批改簡答題（不送學生名字）、可略過感想題、可點符號改判', async () => {
  await page.waitForSelector('h1:has-text("📝 小小孩問卷答案批改")');
  assert.ok(!(await page.isVisible('text=學生名單（用來找出誰沒交）')), '批改老師不用貼名單');
  assert.ok(!(await page.textContent('main')).includes('null'), '畫面不能出現 null');
  const csv = '時間戳記,你的名字,圖書館的書是怎麼排的？,今天最喜歡什麼？\n'
    + '2026/11/17 下午 5:05:00,小美同學,用分類號排,看繪本\n'
    + '2026/11/17 下午 5:06:00,小明同學,依顏色排,交換書\n'
    + '2026/11/17 下午 5:07:00,小華同學,照大小,看繪本\n';
  await page.setInputFiles('input[type=file][accept*=csv]', { name: '小小孩問卷（1-3年級）.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await page.waitForSelector('text=共 3 筆回覆');
  // 沒有表單分數時，「設定正確答案」本來就是打開的
  assert.ok(await page.isVisible('label:has-text("這題不批改") >> nth=1'));
  await page.click('label:has-text("這題不批改") >> nth=1');
  assert.ok(await page.isChecked('label:has-text("這題不批改") >> nth=1 >> input'));
  const before = geminiCalls.length;
  await page.click('button:has-text("🤖 用 AI 批改")');
  await page.waitForSelector('text=AI 批改完成');
  const calls = geminiCalls.slice(before);
  assert.equal(calls.length, 1, '只批改沒被略過的那一題');
  assert.ok(calls[0].text.includes('S1：用分類號排'));
  assert.ok(!/小美|小明|小華/.test(calls[0].text), 'AI 不能看到學生名字');
  assert.ok(calls[0].text.includes('小小孩（低年級）'));
  assert.equal(calls[0].key, 'FAKE-KEY-123', '用的是共用帳號的鑰匙');
  const row = name => page.locator('tr', { hasText: name });
  assert.ok((await row('小美同學').textContent()).includes('①✅'));
  assert.ok((await row('小明同學').textContent()).includes('①❌'));
  assert.ok((await row('小華同學').textContent()).includes('①🟡'));
  assert.ok(!(await row('小美同學').textContent()).includes('②'), '感想題不批改');
  const sum = await page.textContent('.bubble');
  assert.ok(sum.includes('1/3 答對'), sum);
  assert.ok(sum.includes('答對不到六成的學生（2）'), sum);
  // 老師覺得小華其實答對了：點一下 🟡 → ❌，再點 → ✅
  await row('小華同學').locator('button.mark').click();
  await row('小華同學').locator('button.mark').click();
  assert.ok((await row('小華同學').textContent()).includes('①✅'));
  assert.ok((await page.textContent('.bubble')).includes('2/3 答對'));
});

await step('本週名單：1-2年級老師存全對名單', async () => {
  await page.waitForSelector('text=⭐ 全對的學生（2 人）');
  assert.equal(await page.inputValue('select >> nth=-1'), '小小孩', '從檔名自動判斷是小小孩');
  // AI 改過的題目，老師還沒核對 → 不能存
  await page.click('text=💾 把全對名單存進本週名單');
  await page.waitForSelector('text=AI 批改的題目還沒核對');
  // 核對區：依 AI 判的結果分組，看得到學生答案和 AI 的理由（手機也看得到，不用滑鼠移上去）
  const review = page.locator('.output-block:has(h3:has-text("老師核對 AI 的批改"))');
  const rt = await review.textContent();
  assert.ok(rt.includes('用分類號排') && rt.includes('依顏色排') && rt.includes('AI：'), rt);
  assert.ok(rt.includes('✏️ 老師改過'), '老師改過的要標出來');
  assert.ok(!/小美|小明|小華/.test(rt), '核對區只看答案，不列名字');
  await review.locator('label:has-text("我已經看過 AI 的批改")').click();
  await page.click('text=💾 把全對名單存進本週名單');
  await page.waitForSelector('text=已存進本週名單：小小孩全對 2 人');
});

await step('本週名單：切換成 3-8年級老師，上一位的檔案不見了；批改後存全對名單', async () => {
  await page.click('text=🔄 切換工作');
  await pickRole(page, '批改大孩子問卷');
  await page.waitForSelector('h1:has-text("📝 大孩子問卷答案批改")');
  assert.ok(!(await page.isVisible('text=小美同學')), '切換工作後不能看到上一位老師的回覆');
  const csv = '時間戳記,請問你的班級是?,請問你的姓名是?,書怎麼排？,8. 自行編題(問+答)\n2026/11/17 下午 6:00:00,勇氣虎,大明同學,用分類號,不知道\n2026/11/17 下午 6:01:00,恩典鷹,大華同學,依顏色,問：書用什麼排？答：分類號\n';
  await page.setInputFiles('input[type=file][accept*=csv]', { name: '大孩子問卷（4-6年級）.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  // 「請自己出一題並回答」會自動被判斷成「學生自出題」
  assert.equal(await page.inputValue('select:has(option[value=self]) >> nth=1'), 'self');
  // 大孩子：整份不用 AI，老師自己批改
  const before = geminiCalls.length;
  assert.ok(!(await page.isVisible('button:has-text("🤖 用 AI 批改")')), '大孩子問卷不顯示 AI 批改');
  assert.ok(await page.isChecked('label:has-text("這份不用 AI") input'));
  const review = page.locator('.output-block:has(h3:has-text("老師批改"))');
  assert.ok((await review.textContent()).includes('不送給 AI'));
  assert.ok(await page.isVisible('text=⭐ 老師出題全對（0 人）'));
  await review.locator('.review-row', { hasText: '用分類號' }).locator('button.mark').click();
  await page.waitForSelector('text=⭐ 老師出題全對（1 人）');
  await review.locator('.review-row', { hasText: '答：分類號' }).locator('button.mark').click();
  await page.waitForSelector('text=⭐ 自出題全對（1 人）');
  assert.equal(geminiCalls.length, before, '一題都不能送給 AI');
  // 還沒勾「批改完了」不能存
  await page.click('text=💾 把全對名單存進本週名單');
  await page.waitForSelector('text=還沒批改完');
  await page.click('label:has-text("我已經批改完了")');
  await page.click('text=💾 把全對名單存進本週名單');
  await page.waitForSelector('text=已存進本週名單：老師出題全對 1 人、自出題全對 1 人');
});

await step('本週名單：主要老師存未填名單，三份自動合併成一份', async () => {
  await page.click('text=🔄 切換工作');
  await pickRole(page, '踏查、週會、發送');
  await page.click('.tabs >> text=📊 問卷檢查');
  await page.fill('textarea', '姓名\t年級\t班別\n小美同學\t1\t快樂兔\n小明同學\t2\t智慧鹿\n小華同學\t1\t快樂兔\n大明同學\t5\t勇氣虎\n大華同學\t7\t恩典鷹\n沒交甲\t1\t快樂兔\n沒交乙\t6\t忠心象');
  const csv12 = '時間戳記,你的名字,題\n2026/11/17 下午 5:05:00,小美同學,a\n2026/11/17 下午 5:06:00,小明同學,a\n2026/11/17 下午 5:07:00,小華同學,a\n';
  const csv38 = '時間戳記,你的名字,題\n2026/11/17 下午 6:00:00,大明同學,a\n2026/11/17 下午 6:01:00,大華同學,a\n';
  await page.setInputFiles('input[type=file][accept*=csv]', [
    { name: '1-2年級問卷.csv', mimeType: 'text/csv', buffer: Buffer.from(csv12) },
    { name: '3-8年級問卷.csv', mimeType: 'text/csv', buffer: Buffer.from(csv38) },
  ]);
  await page.waitForSelector('text=未交（2）');
  await page.click('text=💾 把未填名單存進本週名單');
  await page.waitForSelector('text=已存進本週名單：未填問卷 2 人');
  await page.click('.tabs >> text=📋 本週名單');
  await page.waitForSelector('text=🎉 全部都完成了');
  const text = await page.textContent('.bubble');
  const want = [
    '未填問卷：（補填問卷、抄未完成作業箴言3次/一年級1次）\n1年級 快樂兔：沒交甲\n6年級 忠心象：沒交乙',
    '大孩子老師出題全對：（5元心幣）\n大明同學',
    '大孩子自出題全對：（5元心幣）\n大華同學',
    '小小孩全對：（10元心幣）\n小美同學、小華同學',
  ];
  let at = -1;
  for (const w of want) { const i = text.indexOf(w); assert.ok(i > at, `順序或內容不對：${w}\n---\n${text}`); at = i; }
});

await step('名單格式：可以在設定改獎勵文字', async () => {
  await page.click('.tabs >> text=⚙️ 設定');
  const note = page.locator('.card:has-text("本週名單的格式") input >> nth=7');
  assert.equal(await note.inputValue(), '10元心幣');
  await note.fill('20元心幣');
  await page.click('text=💾 儲存設定');
  await page.waitForSelector('text=設定已儲存');
  await page.click('.tabs >> text=📋 本週名單');
  assert.ok((await page.textContent('.bubble')).includes('小小孩全對：（20元心幣）'));
});

await step('學季週次：設定第一週日期後，踏查自動填年級範圍；手動改過的不被蓋掉', async () => {
  await page.click('.tabs >> text=⚙️ 設定');
  await page.fill('.card:has-text("發送時間") input[type=date]', '2026-09-28');
  await page.click('text=💾 儲存設定');
  await page.waitForSelector('text=設定已儲存');
  await page.click('.tabs >> text=🚌 踏查');
  await page.click('text=🆕 開始新的一次');
  const setDate = async d => { await page.fill('input[type=date] >> nth=0', d); await page.dispatchEvent('input[type=date] >> nth=0', 'change'); };
  const ranges = async () => [await page.inputValue('input[placeholder="例如：1-3"]'), await page.inputValue('input[placeholder="例如：4-6"]')];
  const cases = [['2026-09-29', 1, ['1-2', '3-8']], ['2026-10-06', 2, ['1-3', '4-6']], ['2026-10-13', 3, ['1-3', '4-8']], ['2026-10-27', 5, ['1-2', '3-8']], ['2026-11-24', 9, ['1-2', '3-8']], ['2026-12-01', 10, ['1-3', '4-6']]];
  for (const [d, n, want] of cases) {
    await setDate(d);
    assert.deepEqual(await ranges(), want, `${d} 第${n}週`);
    assert.ok((await page.textContent('text=這是學季第')).includes(`第 ${n} 週`));
  }
  await page.fill('input[placeholder="例如：1-3"]', '1-4');
  await page.fill('input[placeholder="例如：4-6"]', '5-8');
  await page.click('label:has-text("小小孩問卷連結")');
  assert.deepEqual(await ranges(), ['1-4', '5-8'], '手動改的要保留');
  await setDate('2026-12-08');
  assert.ok((await page.textContent('main')).includes('不在這個學季的 1～10 週內'));
});

await step('踏查地點：新增、一次貼上、搜尋（打名字知道什麼時候去過）', async () => {
  // 開學日是 11/16：先把學季第一週設成它（這樣第 1 週就是 11/17）
  await page.click('.tabs >> text=⚙️ 設定');
  await page.fill('.card:has-text("發送時間") input[type=date]', '2026-11-16');
  await page.click('text=💾 儲存設定');
  await page.waitForSelector('text=設定已儲存');
  await page.click('.tabs >> text=📍 踏查地點');
  await page.waitForSelector('h1:has-text("📍 踏查地點")');
  assert.ok((await page.textContent('main')).includes('每週二 13:30 出發、16:00 回到青埔'));
  await page.fill('input[placeholder*="台灣滷味博物館"]', '台灣滷味博物館');
  await page.fill('input[placeholder*="去過的日期"]', '115/9/29');
  await page.click('button:has-text("儲存")');
  await page.waitForSelector('.topic >> text=台灣滷味博物館');
  await page.fill('textarea[placeholder*="一行一個，用逗號分開"]', [
    '地點,室內或室外,日期', '高雄市立總圖,室內,115/8/4;115/3/10', '愛河河堤,室外,115/7/7', '植物園,室內外', '消防局,室內', '美術館,室內,115/5/5',
    '城市公園,室外', '海邊步道,室外,114/11/4', '科學工藝博物館,室內', '警察局,室內,115/6/2', '亂寫的,不知道',
  ].join('\n'));
  await page.click('text=加入這些地點');
  await page.waitForSelector('text=新增 9 個');
  assert.ok(await page.isVisible('text=請寫「室內」「室外」或「室內外」'), '看不懂的那行要提醒');
  assert.ok(await page.isVisible('text=共 11 個地點'));
  await page.fill('input[placeholder*="打地點名稱"]', '總圖');
  const card = await page.textContent('.topic');
  assert.ok(card.includes('高雄市立總圖') && card.includes('去過 2 次，最近一次 115/08/04'), card);
  assert.equal(await page.locator('.topic').count(), 1);
  assert.ok(!(await page.textContent('main')).includes('地點庫裡沒有「總圖」'), '找得到相近的，就不能說「沒有」');
  await page.fill('input[placeholder*="打地點名稱"]', '臺灣滷味　博物館');
  assert.ok((await page.textContent('.topic')).includes('台灣滷味博物館'), '台／臺、空白都要能找到');
  await page.fill('input[placeholder*="打地點名稱"]', '沒這個地方');
  await page.waitForSelector('text=地點庫裡沒有「沒這個地方」');
  await page.fill('input[placeholder*="打地點名稱"]', '');
});

await step('踏查地點：自動排 10 週，晴天不重複（總圖除外）、雨天一定是室內', async () => {
  await page.click('text=🗓️ 自動排 10 週');
  await page.waitForSelector('text=第 10 週');
  assert.equal(await page.locator('.plan-row select').count(), 30);
  const rows = await page.$$eval('.plan-row', els => els.map(e => [...e.querySelectorAll('select')].slice(0, 2).map(s => s.selectedOptions[0].textContent)));
  assert.equal(rows.length, 10);
  const sunny = rows.map(r => r[0]);
  const others = sunny.filter((_, i) => ![0, 4, 8].includes(i));
  assert.equal(new Set(others).size, 7, '除了固定的總圖，晴天地點不重複：' + sunny);
  for (const i of [0, 4, 8]) assert.ok(sunny[i].includes('總圖'), '第 1、5、9 週是總圖：' + sunny);
  for (const r of rows) assert.ok(!r[1].startsWith('🌳') && !r[1].includes('（空）'), '雨天備案不能是室外或空的：' + r[1]);
  assert.ok((await page.textContent('main')).includes('115/11/17（二）'), '第 1 週是 11/17');
  assert.ok((await page.textContent('main')).includes('116/01/19（二）'), '第 10 週是 1/19');
});

await step('踏查地點：每週的地點可以自己改，重新整理還在', async () => {
  const sel = page.locator('.plan-row').first().locator('select').first();
  await sel.selectOption({ label: '🏠 警察局' });
  await page.reload();
  await page.click('.tabs >> text=📍 踏查地點');
  await page.waitForSelector('text=第 10 週');
  assert.equal(await page.locator('.plan-row').first().locator('select').first().evaluate(s => s.selectedOptions[0].textContent), '🏠 警察局');
});

await step('踏查：行程表自動帶入 13:30 出發／16:00 回青埔；打地點顯示去過；產生後自動記一次', async () => {
  await page.click('.tabs >> text=🚌 踏查');
  await page.click('text=🆕 開始新的一次');
  assert.equal(await page.inputValue('textarea[placeholder*="行程表、學習單的文字"]'), '13:30 從青埔出發\n16:00 回到青埔');
  await page.fill('input[placeholder*="高雄市立圖書館"]', '高雄市立總圖');
  await page.waitForSelector('text=去過 2 次，最近一次 115/08/04');
  assert.ok((await page.textContent('main')).includes('🏠 室內'));
  // 計畫裡有這一天的話，會出現快速填入按鈕
  await page.fill('input[type=date] >> nth=0', '2026-11-17');
  await page.dispatchEvent('input[type=date] >> nth=0', 'change');
  await page.waitForSelector('text=本週計畫：');
  assert.ok(await page.isVisible('button:has-text("☀️ 天晴")'));
  await page.click('button:has-text("☀️ 天晴")');
  assert.equal(await page.inputValue('input[placeholder*="高雄市立圖書館"]'), '警察局');
  // 一個地點庫裡沒有的新地點
  await page.fill('input[placeholder*="高雄市立圖書館"]', '全新的博物館');
  await page.waitForSelector('text=還不在地點庫裡');
  await page.fill('textarea[placeholder*="行程表、學習單的文字"]', '13:30 從青埔出發\n14:00 參觀\n16:00 回到青埔');
  await page.click('button:has-text("✨ 產生文案")');
  await page.waitForSelector('text=📝 教學紀錄');
  await page.click('.tabs >> text=📍 踏查地點');
  await page.fill('input[placeholder*="打地點名稱"]', '全新的博物館');
  await page.waitForSelector('.topic:has-text("全新的博物館")');
  const c = await page.textContent('.topic');
  assert.ok(c.includes('去過 1 次，最近一次 115/11/17'), c);
  assert.ok(c.includes('請確認室內／室外'), '自動加入的新地點要請老師確認室內外');
  // 同一個地點同一天不會重複記
  await page.fill('input[placeholder*="打地點名稱"]', '');
});

await step('前一週決定：選晴天或雨天＋勾已預約，踏查頁當天自動填好地點', async () => {
  await page.click('.tabs >> text=📍 踏查地點');
  await page.waitForSelector('.plan-row');
  // 第 2 週（11/24）：決定下雨，先不預約 → 提醒
  const row2 = page.locator('.plan-row').nth(1);
  const rainyName = await row2.locator('select').nth(1).evaluate(sel => sel.selectedOptions[0].textContent.replace(/^\S+\s/, ''));
  await row2.locator('select').nth(2).selectOption('rainy');
  await page.waitForSelector(`.plan-row >> nth=1 >> text=決定去：${rainyName}`);
  assert.ok((await page.locator('.plan-row').nth(1).textContent()).includes('還沒標記已預約'));
  await page.locator('.plan-row').nth(1).locator('input[type=checkbox]').check();
  await page.waitForSelector('.plan-row >> nth=1 >> text=✅ 已預約');
  // 踏查頁：選 11/24，地點自動填好
  await page.click('.tabs >> text=🚌 踏查');
  await page.click('text=🆕 開始新的一次');
  await page.fill('input[type=date] >> nth=0', '2026-11-24');
  await page.dispatchEvent('input[type=date] >> nth=0', 'change');
  await page.waitForSelector('text=前一週已決定：☔ 下雨去');
  assert.equal(await page.inputValue('input[placeholder*="高雄市立圖書館"]'), rainyName);
  assert.ok((await page.textContent('main')).includes('✅ 已預約'));
  // 老師自己改的地點，換日期時不會被硬蓋
  await page.fill('input[placeholder*="高雄市立圖書館"]', '老師自己打的地點');
  await page.fill('input[type=date] >> nth=0', '2026-12-01');
  await page.dispatchEvent('input[type=date] >> nth=0', 'change');
  assert.equal(await page.inputValue('input[placeholder*="高雄市立圖書館"]'), '老師自己打的地點');
});

await step('匯入地點 Excel：新增、合併去過日期、交通／季節標籤、本季行程（找不到的會提醒）', async () => {
  if (!FAKE_PLACES) throw new Error('沒有提供測試用地點檔');
  await page.click('.tabs >> text=📍 踏查地點');
  await page.waitForSelector('.plan-row');
  await page.setInputFiles('.card:has(h2:has-text("匯入地點檔案")) input[type=file]', FAKE_PLACES);
  await page.waitForSelector('text=匯入完成：新增 2 個地點、更新 1 個');
  const msg = await page.textContent('main');
  assert.ok(msg.includes('已匯入本季行程 1 週'), '本季行程要匯入');
  assert.ok(msg.includes('第 4 週「不存在的地點」'), '找不到的地點要提醒');
  await page.fill('input[placeholder*="打地點名稱"]', '愛河河堤');
  let c = await page.textContent('.topic');
  assert.ok(c.includes('去過 2 次，最近一次 115/07/07') && c.includes('🚇 捷運'), c);
  await page.fill('input[placeholder*="打地點名稱"]', '測試室內館甲');
  c = await page.textContent('.topic');
  assert.ok(c.includes('去過 2 次') && c.includes('🍂') && c.includes('捷運 R9'), c);
  await page.fill('input[placeholder*="打地點名稱"]', '測試戶外園乙');
  c = await page.textContent('.topic');
  assert.ok(c.includes('🚌 專車') && c.includes('請確認室內／室外') && c.includes('還沒去過'), c);
  await page.fill('input[placeholder*="打地點名稱"]', '');
  const w3 = page.locator('.plan-row').nth(2);
  assert.ok((await w3.locator('select').first().evaluate(s => s.selectedOptions[0].textContent)).includes('測試室內館甲'));
  assert.ok(await w3.locator('input[type=checkbox]').isChecked(), '標「是」的要勾已預約');
  // 再匯入一次，去過的日期不會重複
  dialogYes = false;
  await page.setInputFiles('.card:has(h2:has-text("匯入地點檔案")) input[type=file]', FAKE_PLACES);
  await page.waitForSelector('text=新增 0 個地點、更新 3 個');
  dialogYes = true;
  await page.fill('input[placeholder*="打地點名稱"]', '測試室內館甲');
  assert.ok((await page.textContent('.topic')).includes('去過 2 次'));
  await page.fill('input[placeholder*="打地點名稱"]', '');
});

await step('自動排 10 週：第 1、5、9 週固定總圖；秋冬學季優先排秋冬的地點', async () => {
  await page.click('text=🗓️ 自動排 10 週');
  await page.waitForTimeout(300);
  const sunny = await page.$$eval('.plan-row', els => els.map(e => e.querySelector('select').selectedOptions[0].textContent));
  for (const i of [0, 4, 8]) assert.ok(sunny[i].includes('高雄市立總圖'), `第 ${i + 1} 週：${sunny[i]}`);
  assert.equal(sunny.filter(s => s.includes('總圖')).length, 3, sunny.join('/'));
  assert.ok(!sunny.slice(0, 3).some(s => s.includes('測試戶外園乙')), '夏季的地點不該排在最前面：' + sunny.join('/'));
  // 取消勾選就照一般方式排
  await page.uncheck('label:has-text("固定去總圖") input');
  await page.click('text=🗓️ 自動排 10 週');
  await page.waitForTimeout(300);
  const s2 = await page.$$eval('.plan-row', els => els.map(e => e.querySelector('select').selectedOptions[0].textContent));
  assert.ok(s2.filter(s => s.includes('總圖')).length <= 1, s2.join('/'));
});

await step('匯入地點檔案：PDF、壓縮檔（Word、PPT、文字檔）、照片一次選；先遮個資、勾同意才送 AI；AI 找到的先檢查再匯入', async () => {
  if (!FAKE_ZIP || !LIBS_DIR) throw new Error('沒有提供測試用檔案或讀檔工具');
  // 先在問卷檢查貼上學生名單（不用存）：送給 AI 之前，名單裡的名字會被遮掉
  await page.click('.tabs >> text=📊 問卷檢查');
  await page.fill('textarea[placeholder*="姓名"]', '姓名\t年級\t班別\n測試甲乙\t3\t快樂兔');
  // 用 Chromium 做一份有中文字的 PDF（像舊的行程表：有聯絡人電話、禁足名單、一串名字）
  const pp = await context.newPage();
  await pp.setContent(`<meta charset="utf-8"><h1>110學年度第一學季 戶外踏查行程</h1>
    <table border="1"><tr><th>週次</th><th>日期</th><th>地點</th><th>聯絡人</th></tr>
    <tr><td>一</td><td>9/28</td><td>測試科學館（室內）</td><td>王老師 0912-345-678</td></tr>
    <tr><td>二</td><td>10/5</td><td>測試濕地公園</td><td>帶隊：測試甲乙</td></tr></table>
    <p>禁足名單：測試丙丁、測試戊己</p><p>林小一 陳小二 張小三 李小四</p>`);
  const pdf = await pp.pdf({ format: 'A4' });
  await pp.close();
  await page.click('.tabs >> text=📍 踏查地點');
  const card = page.locator('.card:has(h2:has-text("匯入地點檔案"))');
  const before = geminiCalls.length;
  await card.locator('input[type=file]').setInputFiles([
    { name: '110學年第一學季.pdf', mimeType: 'application/pdf', buffer: pdf },
    { name: '舊資料.zip', mimeType: 'application/zip', buffer: readFileSync(FAKE_ZIP) },
    { name: 'photo.jpg', mimeType: 'image/jpeg', buffer: await makeJpeg(page, 1200, 900, '#486') },
  ]);
  await card.locator('text=要請 AI 幫忙找地點').waitFor({ timeout: 30000 });
  let t = await card.textContent();
  assert.ok(t.includes('舊版.doc') && t.includes('舊版 Word（.doc）讀不到'), '舊版 Word 要說明怎麼辦');
  assert.ok(!t.includes('._說明.txt'), 'Mac 的隱藏檔要略過');
  for (const n of ['110學年第一學季.pdf', '未來地點.docx', '地點簡報.pptx', '說明.txt', '行程.csv', 'photo.jpg']) assert.ok(t.includes(n), `要列出 ${n}：${t}`);
  assert.ok(t.includes('已用問卷名單的 1 個名字幫忙遮'), t);
  assert.ok(/已遮掉：.*學生名字 1 個/.test(t) && /電話 \d 個/.test(t) && /名單、禁足等整行 \d 行/.test(t), t);
  assert.equal(geminiCalls.length, before, '還沒按同意，不能送給 AI');
  const go = card.locator('button:has-text("請 AI 找出地點")');
  assert.ok(await go.isDisabled(), '要先勾同意');
  await card.locator('label:has-text("可以把這些內容傳給 Google Gemini")').click();
  await go.click();
  await card.locator('h3:has-text("AI 找到")').waitFor({ timeout: 30000 });
  // 送給 AI 的內容：有地點，沒有個資
  const calls = geminiCalls.slice(before);
  assert.equal(calls.length, 2, `文字一批、照片一批：${JSON.stringify(calls.map(c => ({ mimes: c.mimes, len: c.text.length, files: [...c.text.matchAll(/【檔案】(.*)/g)].map(m => m[1]) })))}`);
  // 只看「檔案內容」那一段（給 AI 的指示裡本來就有「不要抄禁足名單」這種字）
  const sent = calls.map(c => (c.text.includes('\n\n【檔案】') ? c.text.slice(c.text.indexOf('\n\n【檔案】')) : '')).join('\n');
  for (const must of ['測試科學館', '測試濕地公園', '測試天文台 | 室內 | 捷運 R5 站走 3 分鐘', '愛河河堤', '【第 1 張投影片】', '測試博物館 介紹', '115/3/10 | 測試動物園 | 要預約']) assert.ok(sent.includes(must), `要送 ${must}`);
  for (const never of ['0912-345-678', '測試甲乙', '禁足', '測試丙丁', '林小一', '王老師']) assert.ok(!sent.includes(never), `不可以送出：${never}`);
  assert.deepEqual(calls.map(c => c.mimes.join()).sort(), ['', 'image/jpeg']);
  // 檢查表
  t = await card.textContent();
  assert.ok(t.includes('AI 找到 8 個地點'), t);
  const row = (name) => card.locator('.ai-row', { has: page.locator(`input[data-name="${name}"]`) });
  assert.ok(!(await row('AI亂編的地方').locator('input[type=checkbox]').isChecked()), '原文找不到的，預設不匯入');
  assert.ok((await row('AI亂編的地方').textContent()).includes('原文找不到這個名字'));
  assert.ok((await row('測試濕地公園').textContent()).includes('110/10/06 不是星期二'));
  assert.ok((await row('測試濕地公園').textContent()).includes('室內／室外是 AI 猜的'));
  assert.ok((await row('照片裡的步道').textContent()).includes('從掃描檔／照片讀的'));
  assert.ok((await row('愛河河堤').textContent()).includes('只會合併日期，室內／室外照原本的'));
  const river = row('愛河河堤').locator('select');
  assert.ok(await river.isDisabled(), '已經確認過的地點，不能在這裡被 AI 改');
  assert.equal(await river.evaluate(x => x.value), 'outdoor', '顯示原本的室外，不是 AI 猜的室內');
  assert.ok(!(await row('愛河河堤').textContent()).includes('AI 猜的'));
  assert.ok(t.includes('防災演練'), '不算地點的也列出來');
  // 手機寬度：檢查表不能左右捲動
  await page.setViewportSize({ width: 390, height: 844 });
  if (SHOTS) await card.screenshot({ path: `${SHOTS}/import-review-mobile.png` });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 391), '手機畫面不能左右捲動');
  await page.setViewportSize({ width: 1200, height: 900 });
  // 老師把一個名字改掉再匯入
  await row('測試博物館').locator('input[type=text]').fill('測試博物館（改過）');
  await card.locator('button:has-text("匯入勾選的 7 個地點")').click();
  await card.locator('text=匯入完成：新增 6 個地點、更新 1 個').waitFor();
  const look = async (q) => { await page.fill('input[placeholder*="打地點名稱"]', q); return page.textContent('.topic'); };
  let c = await look('測試天文台');
  assert.ok(c.includes('還沒去過') && c.includes('🚇 捷運') && c.includes('🍂') && c.includes('捷運 R5 站') && !c.includes('請確認室內／室外'), c);
  c = await look('測試科學館');
  assert.ok(c.includes('去過 1 次，最近一次 110/09/28') && c.includes('🏠 室內') && !c.includes('請確認室內／室外'), c);
  c = await look('測試濕地公園');
  assert.ok(c.includes('請確認室內／室外') && c.includes('去過 2 次'), c);
  c = await look('愛河河堤');
  assert.ok(c.includes('去過 3 次') && c.includes('🌳 室外'), `原本的室外不能被 AI 改掉：${c}`);
  assert.ok((await look('測試博物館（改過）')).includes('112/11/21'));
  await page.fill('input[placeholder*="打地點名稱"]', 'AI亂編');
  await page.waitForSelector('text=地點庫裡沒有「AI亂編」');
  await page.fill('input[placeholder*="打地點名稱"]', '');
});

await step('一鍵放入學校歷年地點：126 個，按兩次不重複，老師改過的不會被蓋掉', async () => {
  await page.click('.tabs >> text=📍 踏查地點');
  const count = async () => Number((await page.textContent('main')).match(/共 (\d+) 個地點/)[1]);
  const before = await count();
  await page.click('button:has-text("一鍵放入學校歷年地點")');
  await page.waitForSelector('text=放好了：新增');
  const msg = await page.textContent('text=放好了：新增');
  const [, added, merged] = msg.match(/新增 (\d+) 個地點、更新 (\d+) 個/).map(Number);
  assert.equal(added + merged, 126, msg);
  assert.equal(await count(), before + added);
  await page.fill('input[placeholder*="打地點名稱"]', '珍芳烏魚子');
  const c = await page.textContent('.topic');
  assert.ok(c.includes('去過') && c.includes('🚌 專車'), c);
  await page.fill('input[placeholder*="打地點名稱"]', '');
  await page.click('button:has-text("一鍵放入學校歷年地點")');
  await page.waitForSelector('text=新增 0 個地點、更新 126 個');
  assert.equal(await count(), before + added, '按兩次不會多出來');
});

await step('Gemini 忙不過來（503）：自動重試，最後成功，老師不用重按', async () => {
  let fails = 0;
  const handler = async route => {
    if (route.request().method() === 'POST' && fails < 1) { fails++; return route.fulfill({ status: 503, json: { error: { code: 503, message: 'The model is overloaded.' } } }); }
    return route.fallback();
  };
  await page.route('https://generativelanguage.googleapis.com/**', handler);
  await page.click('.tabs >> text=⛪ 週會');
  await page.fill('textarea[placeholder*="逐字稿"]', '今天我們要談感謝與尊重。'.repeat(10));
  await page.click('text=✨ 整理成家長信');
  await page.waitForSelector('text=Gemini 現在比較忙，自動重試中');
  await page.waitForSelector('text=💌 週會家長信', { timeout: 20000 });
  assert.equal(fails, 1);
  await page.unroute('https://generativelanguage.googleapis.com/**', handler);
});

await step('Gemini 一直忙：同一個模型重試完還是 503 → 自動換別的模型完成；全部都忙時，錯誤訊息附上 Google 說的原因', async () => {
  await page.evaluate(() => { window.__RETRY_DELAYS__ = [20, 20, 20, 20]; });
  const tried = [];
  let allBusy = false;
  const handler = async route => {
    const req = route.request();
    const m = req.url().match(/models\/([^:/?]+):generateContent/);
    if (req.method() === 'POST' && m) {
      tried.push(m[1]);
      if (m[1] === 'gemini-3.8-flash' || allBusy) return route.fulfill({ status: 503, json: { error: { code: 503, message: 'The model is overloaded. Please try again later.' } } });
    }
    return route.fallback();
  };
  await page.route('https://generativelanguage.googleapis.com/**', handler);
  await page.click('.tabs >> text=⛪ 週會');
  await page.fill('textarea[placeholder*="逐字稿"]', '今天我們要談感謝與尊重。'.repeat(10));
  await page.click('text=✨ 整理成家長信');
  for (let i = 0; i < 150 && (!tried.length || await page.locator('.spinner').count()); i++) await page.waitForTimeout(100);
  await page.waitForSelector('text=💌 週會家長信', { timeout: 20000 });
  // 週會信太長會自動再精簡一次（又是一輪），所以只看第一輪：原本的模型 1 次＋重試 4 次，然後換模型
  assert.deepEqual(tried.slice(0, 6), [...Array(5).fill('gemini-3.8-flash'), 'gemini-3.8-flash-lite'], `先換比較不擠的 lite。實際：${tried}`);
  // 全部都忙
  allBusy = true; tried.length = 0;
  await page.click('text=✨ 整理成家長信');
  await page.waitForSelector('text=已經自動試過其他模型', { timeout: 20000 });
  for (let i = 0; i < 100 && await page.locator('.spinner').count(); i++) await page.waitForTimeout(100);
  const t = await page.textContent('main');
  assert.ok(t.includes('錯誤 503：The model is overloaded'), '要附上 Google 說的原因：' + t.slice(-300));
  assert.ok(new Set(tried).size >= 2, `有換模型：${[...new Set(tried)]}`);
  await page.unroute('https://generativelanguage.googleapis.com/**', handler);
  await page.evaluate(() => { delete window.__RETRY_DELAYS__; });
});

await step('AI 看照片一直失敗：可以「先跳過看照片」直接寫文案；勾快速模式時，看照片也用快速模型', async () => {
  await page.evaluate(() => { window.__RETRY_DELAYS__ = [10, 10, 10, 10]; });
  const photoModels = [];
  const handler = async route => {
    const req = route.request();
    if (req.method() === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      const text = body.contents?.[0]?.parts?.find(p => p.text)?.text || '';
      if (text.includes('逐張看照片')) {
        photoModels.push((req.url().match(/models\/([^:]+):/) || [])[1]);
        return route.fulfill({ status: 503, json: { error: { code: 503, message: 'The model is overloaded.' } } });
      }
    }
    return route.fallback();
  };
  await page.route('https://generativelanguage.googleapis.com/**', handler);
  await page.click('.tabs >> text=🚌 踏查');
  await page.click('text=🆕 開始新的一次');
  await page.fill('input[placeholder*="高雄市立圖書館"]', '測試跳過的地方');
  await page.fill('textarea[placeholder*="行程表、學習單的文字"]', '13:30 從青埔出發\n14:00 參觀\n16:00 回到青埔');
  // 先勾快速模式
  const fast = page.locator('label:has-text("快速模式") input');
  if (!(await fast.isChecked())) await fast.check();
  await page.check('text=我確認：要上傳的照片裡');
  await page.setInputFiles('input[type=file][accept="image/*"]', { name: 'x.jpg', mimeType: 'image/jpeg', buffer: await makeJpeg(page, 800, 600, '#468') });
  await page.waitForSelector('.photo');
  assert.ok(await page.isDisabled('button:has-text("✨ 產生文案")'), '還沒看照片，不能產生');
  await page.click('text=🔍 請 AI 看照片');
  await page.waitForSelector('button:has-text("先跳過看照片")', { timeout: 20000 });
  assert.equal(photoModels[0], 'gemini-3.8-flash-lite', `快速模式：看照片先用快速模型（實際：${photoModels}）`);
  await page.click('button:has-text("先跳過看照片")');
  await page.waitForSelector('text=已跳過');
  assert.ok(await page.isEnabled('button:has-text("✨ 產生文案")'), '跳過後可以產生文案');
  const before = geminiCalls.length;
  await page.click('button:has-text("✨ 產生文案")');
  await page.waitForSelector('text=文案完成', { timeout: 20000 });
  assert.ok(geminiCalls.slice(before).some(c => c.text.includes('（沒有照片）')), '跳過時，文案不寫照片內容');
  await fast.uncheck();
  await page.unroute('https://generativelanguage.googleapis.com/**', handler);
  await page.evaluate(() => { delete window.__RETRY_DELAYS__; });
});

await step('不同老師的資料分開', async () => {
  await page.click('text=登出');
  await page.fill('input[autocomplete=username]', 'teacherB@example.com');
  await page.fill('input[type=password]', 'secret456');
  await page.click('summary:has-text(\"第一次使用\")'); await page.click('button:has-text(\"建立這個帳號\")');
  await pickRole(page, '踏查、週會、發送');
  await page.waitForSelector('text=⚙️ 設定');
  await page.click('.tabs >> text=🗂️ 紀錄');
  await page.waitForSelector('text=🚌 踏查（0）');
  assert.ok(!(await page.isVisible('.tabs >> text=學習主題庫')), '學習主題庫已移除');
  // 另一位老師：看不到老師 A 的 Gemini 鑰匙和郵差設定，要貼自己的
  await page.click('.tabs >> text=⚙️ 設定');
  assert.equal(await page.inputValue('input[placeholder*="Google AI Studio"]'), '', '不能看到別人的 Gemini 鑰匙');
  assert.equal(await page.inputValue('input[placeholder*="script.google.com"]'), '', '不能看到別人的郵差網址');
  await page.fill('input[placeholder*="Google AI Studio"]', 'teacher-B-own-key');
  await page.click('text=💾 儲存設定');
  await page.waitForSelector('text=設定已儲存');
  await page.click('text=登出');
  await page.fill('input[autocomplete=username]', 'teacherA@example.com');
  await page.fill('input[type=password]', 'wrongpass');
  await page.click('button:has-text("登入")');
  await page.waitForSelector('text=帳號或密碼錯誤');
});

await step('帳號：只打 teacher 就能註冊與登入（不用 Email、大小寫與空白不影響）', async () => {
  const p = await context.newPage();
  await p.goto(BASE);
  if (await p.isVisible('text=登出')) { await p.click('text=登出'); }
  await p.fill('input[autocomplete=username]', 'teacher');
  await p.fill('input[type=password]', 'Fake-Pass-9876');
  await p.click('summary:has-text("第一次使用")'); await p.click('button:has-text("建立這個帳號")');
  await pickRole(p, '踏查、週會、發送');
  await p.waitForSelector('text=⚙️ 設定');
  await p.click('text=登出');
  // 大小寫、前後空白都沒關係
  await p.fill('input[autocomplete=username]', '  Teacher ');
  await p.fill('input[type=password]', 'Fake-Pass-9876');
  await p.click('button:has-text("登入")');
  await p.waitForSelector('text=今天要做什麼工作？');
  await p.click('text=登出');
  // 密碼打錯
  await p.fill('input[autocomplete=username]', 'teacher');
  await p.fill('input[type=password]', 'wrong-pass');
  await p.click('button:has-text("登入")');
  await p.waitForSelector('text=帳號或密碼錯誤');
  // 不能重複註冊
  await p.click('summary:has-text("第一次使用")'); await p.click('button:has-text("建立這個帳號")');
  await p.waitForSelector('text=已經註冊過了');
  // 沒打帳號
  await p.fill('input[autocomplete=username]', '');
  await p.click('button:has-text("登入")');
  await p.waitForSelector('text=請輸入帳號');
  assert.ok(!(await p.textContent('main')).includes('Email'), '登入畫面不能再出現 Email 這個字');
  await p.close();
});

// 手機畫面
const mobile = await browser.newContext({ viewport: { width: 375, height: 740 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const mp = await mobile.newPage();
mp.on('pageerror', e => pageErrors.push(e.message));
await step('手機畫面：沒有左右捲動', async () => {
  await mp.goto(BASE);
  await mp.fill('input[autocomplete=username]', 'm@example.com');
  await mp.fill('input[type=password]', 'secret789');
  await mp.click('summary:has-text(\"第一次使用\")'); await mp.click('button:has-text(\"建立這個帳號\")');
  await pickRole(mp, '踏查、週會、發送');
  await mp.waitForSelector('text=⚙️ 設定');
  for (const tab of ['🚌 踏查', '⛪ 週會', '📤 本週發送', '📍 踏查地點', '📊 問卷檢查', '📋 本週名單', '🗂️ 紀錄', '⚙️ 設定']) {
    await mp.click(`.tabs >> text=${tab}`);
    await mp.waitForTimeout(150);
    const overflow = await mp.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `${tab} 有左右捲動 ${overflow}px`);
    assert.ok(!/null|undefined/.test(await mp.textContent('main')), `${tab} 畫面出現 null/undefined`);
  }
  if (SHOTS) {
    await mp.click('.tabs >> text=🚌 踏查');
    await mp.screenshot({ path: `${SHOTS}/mobile-trip.png`, fullPage: false });
  }
});

await step('淺色／深色：按右上角按鈕切換，重新整理還記得', async () => {
  const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const before = await bg();
  const label1 = await page.textContent('#themeBtn');
  await page.click('#themeBtn');
  const after = await bg();
  assert.notEqual(after, before, '背景顏色要變');
  assert.notEqual(await page.textContent('#themeBtn'), label1, '按鈕文字要變');
  await page.reload();
  await page.waitForSelector('#themeBtn');
  assert.equal(await bg(), after, '重新整理後還是剛剛選的');
  await page.click('#themeBtn');
  assert.equal(await bg(), before, '再按一次切回來');
});

await step('沒有 JavaScript 錯誤', async () => {
  assert.deepEqual(pageErrors, []);
});

await browser.close();
for (const r of results) console.log(r.join(' '));
const failed = results.filter(r => r[0] === '❌').length;
console.log(`\n${results.length - failed} 通過，${failed} 失敗`);
process.exit(failed ? 1 : 0);
