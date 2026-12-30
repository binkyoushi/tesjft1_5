'use strict';

/* =====================================================================
   KONFIGURASI — ubah bagian ini sesuai kebutuhan
   ===================================================================== */
const CONFIG = {
  judul: 'Tes Pilihan Ganda',
  jumlahSoal: 103,                        // HARUS sama dengan TOTAL_SOAL di Code.gs
  durasiMenit: 80,                        // lama pengerjaan; 0 = tanpa batas waktu
  scriptUrl: 'https://script.google.com/macros/s/AKfycbyCrYvP5Pq0pjiA4KI8ZMkUem0aI8H1T1MW4ERtOo1W5XBaRbb4-3B_vNiguOJtDwdFDQ/exec', // URL Web App Apps Script (berakhiran /exec)
  pdfUrl: 'soal.pdf',                     // file PDF soal; isi '' agar siswa memilih file sendiri
  simpanPdfLokal: true,                   // PDF yang dipilih siswa disimpan di perangkat (IndexedDB)
  lanjutOtomatis: true,                   // setelah memilih opsi, langsung lanjut ke soal berikutnya
  daftarAudio: [],                        // audio didefinisikan langsung: [{ no: 3, src: 'audio/soal3.mp3', judul: 'Percakapan 1' }]
  audioManifest: 'audio.json',            // file daftar audio; isi '' bila tidak memakai manifes. Daftar kosong = tombol audio disembunyikan
};

/* Override cepat via URL (untuk uji coba): ?script=...&pdf=...&menit=... */
(function () {
  const q = new URLSearchParams(location.search);
  if (q.get('script')) CONFIG.scriptUrl = q.get('script');
  if (q.get('pdf') !== null) CONFIG.pdfUrl = q.get('pdf');
  if (q.get('menit') !== null) CONFIG.durasiMenit = Math.max(0, parseInt(q.get('menit'), 10) || 0);
  if (q.get('soal') !== null) { const n = parseInt(q.get('soal'), 10); if (n > 0) CONFIG.jumlahSoal = n; }
})();

/* =====================================================================
   KONSTANTA & KEADAAN GLOBAL
   ===================================================================== */
const N = CONFIG.jumlahSoal;
const OPSI = ['A', 'B', 'C', 'D', 'E'];
const ZMIN = 0.6, ZMAX = 4, LANGKAH = 1.25, LEBAR_MAKS = 900; // px, batas lebar halaman di layar besar
const KUNCI_STATE = 'tespg.state.v2';

const el = (id) => document.getElementById(id);

let state = null;            // { fase, nama, jawaban{}, no, mulaiTs, terkirim, pdfNama }
let pdfjs = null;            // pustaka pdf.js
let pdfDoc = null;           // dokumen pdf yang terbuka
let halaman = [];            // data tiap halaman: {w,h,el,canvas,skala,terlihat,merender,ulang}
let maxW = 0;                // lebar halaman terlebar (pt css saat scale 1)
let fitScale = 1;            // skala agar zoom 1 = pas lebar layar
let zoom = 1;                // zoom aktif (relatif terhadap pas-lebar)
let halSekarang = 1;         // halaman yang sedang terlihat
let antrean = new Set();     // indeks halaman yang menunggu dirender
let sedangRender = false;
let ioPdf = null;
let timerId = null;
let wakelock = null;
let mengirim = false;
let lastTap = null;
let pinch = null;
let ketukan = null;

const CDNS = [
  { lib: 'lib/pdf.min.js', worker: 'lib/pdf.worker.min.js' }, // lokal (utama)
  { lib: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js', worker: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js' },
  { lib: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js', worker: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js' },
];
const CMAP = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/cmaps/';
const FONTS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/standard_fonts/';

/* =====================================================================
   PENYIMPANAN STATE (anti-refresh)
   ===================================================================== */
function stateBaru(nama) {
  return { fase: 'mulai', nama: nama || '', jawaban: {}, no: 1, mulaiTs: 0, terkirim: false, pdfNama: '' };
}
function muatState() {
  try { const s = JSON.parse(localStorage.getItem(KUNCI_STATE)); return s && typeof s === 'object' ? s : null; }
  catch { return null; }
}
function simpanState() {
  try { localStorage.setItem(KUNCI_STATE, JSON.stringify(state)); } catch { /* penuh? abaikan */ }
}

/* =====================================================================
   INDEXEDDB — menyimpan PDF pilihan siswa agar tidak hilang saat refresh
   ===================================================================== */
function idbBuka() {
  return new Promise((ok, gagal) => {
    const q = indexedDB.open('tespg', 1);
    q.onupgradeneeded = () => q.result.createObjectStore('file');
    q.onsuccess = () => ok(q.result);
    q.onerror = () => gagal(q.error);
  });
}
async function idbSimpan(k, v) {
  try {
    const db = await idbBuka();
    return new Promise((ok) => {
      const t = db.transaction('file', 'readwrite');
      t.objectStore('file').put(v, k);
      t.oncomplete = () => ok(true);
      t.onerror = () => ok(false);
    });
  } catch { return false; }
}
async function idbAmbil(k) {
  try {
    const db = await idbBuka();
    return new Promise((ok) => {
      const t = db.transaction('file', 'readonly');
      const rq = t.objectStore('file').get(k);
      rq.onsuccess = () => ok(rq.result || null);
      rq.onerror = () => ok(null);
    });
  } catch { return null; }
}

/* =====================================================================
   MODAL & OVERLAY
   ===================================================================== */
function bukaModal(judul, pesan, tombol) {
  return new Promise((res) => {
    el('modalJudul').textContent = judul;
    el('modalPesan').textContent = pesan;
    const aksi = el('modalAksi');
    aksi.innerHTML = '';
    (tombol || [{ t: 'OK', v: true, utama: true }]).forEach((t) => {
      const b = document.createElement('button');
      b.className = 'btn ' + (t.utama ? 'btnUtama' : 'btnSekunder2');
      b.textContent = t.t;
      b.onclick = () => { el('modal').hidden = true; res(t.v); };
      aksi.appendChild(b);
    });
    el('modal').hidden = false;
  });
}
function modalTunggu(judul, pesan) {
  el('modalJudul').textContent = judul;
  el('modalPesan').textContent = pesan;
  el('modalAksi').innerHTML = '<div class="spinner"></div>';
  el('modal').hidden = false;
}
function tutupModal() { el('modal').hidden = true; }

function tampilMuat(tampil, teks) {
  el('muatOverlay').hidden = !tampil;
  if (teks) el('muatTeks').textContent = teks;
  if (tampil) setMuatProgres(0);
}
function setMuatProgres(r) { el('muatBar').style.width = Math.round(Math.min(1, r) * 100) + '%'; }

/* =====================================================================
   PUSTAKA PDF.JS — lokal dulu, cadangan CDN
   ===================================================================== */
function ambilPdfjs() { return window.pdfjsLib || (window['pdfjs-dist/build/pdf'] ? window['pdfjs-dist/build/pdf'] : null); }
function muatSkrip(src) {
  return new Promise((ok, gagal) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok; s.onerror = () => gagal(new Error('gagal memuat ' + src));
    document.head.appendChild(s);
  });
}
async function pastikanPdfjs() {
  pdfjs = ambilPdfjs();
  let idx = 0;
  if (!pdfjs) {
    for (let i = 1; i < CDNS.length; i++) {
      try { await muatSkrip(CDNS[i].lib); } catch { /* lanjut ke CDN berikutnya */ }
      if ((pdfjs = ambilPdfjs())) { idx = i; break; }
    }
  }
  if (!pdfjs) return false;
  pdfjs.GlobalWorkerOptions.workerSrc = CDNS[idx].worker;
  return true;
}

/* =====================================================================
   MEMUAT PDF
   ===================================================================== */
async function muatPdf(sumber) {
  tampilMuat(true, 'Memuat soal\u2026');
  try {
    const url = sumber.url || URL.createObjectURL(sumber.blob);
    const task = pdfjs.getDocument({ url, cMapUrl: CMAP, cMapPacked: true, standardFontDataUrl: FONTS });
    task.onProgress = (d) => { if (d && d.total) setMuatProgres(d.loaded / d.total); };
    const doc = await task.promise;
    if (pdfDoc) { try { pdfDoc.destroy(); } catch { } }
    pdfDoc = doc;
    zoom = 1;
    await bacaUkuran();
    tampilMuat(true, 'Menyiapkan halaman\u2026');
    ukuranFit();
    bangunHalaman();
    jadwalRender();
    tampilMuat(false);
    return { ok: true };
  } catch (err) {
    tampilMuat(false);
    console.error('Gagal memuat PDF:', err);
    return { ok: false, pesan: pesanGagalPdf(err) };
  }
}
function pesanGagalPdf(err) {
  const nama = err && err.name;
  if (nama === 'MissingPDFException') return 'File PDF tidak ditemukan di alamat tersebut.';
  if (nama === 'InvalidPDFException') return 'File ini bukan PDF yang valid atau rusak.';
  if (nama === 'UnexpectedResponseException') return 'Server menjawab dengan kesalahan (kode ' + (err.status || '?') + ').';
  return (err && err.message) ? err.message : 'Kesalahan tidak dikenal.';
}

async function bacaUkuran() {
  halaman = []; maxW = 0;
  for (let i = 1; i <= pdfDoc.numPages; i++) {
    const p = await pdfDoc.getPage(i);
    const vp = p.getViewport({ scale: 1 });
    halaman.push({ w: vp.width, h: vp.height, el: null, canvas: null, skala: 0, terlihat: false, merender: false, ulang: false });
    if (vp.width > maxW) maxW = vp.width;
  }
}
function ukuranFit() {
  const w = el('penampil').clientWidth || 320;
  fitScale = Math.min(w, LEBAR_MAKS) / (maxW || 1);
}
function bangunHalaman() {
  const kotak = el('halaman');
  kotak.innerHTML = '';
  ioSiapkan();
  halaman.forEach((d, i) => {
    const p = document.createElement('div');
    p.className = 'page';
    p.dataset.no = String(i + 1);
    p.style.aspectRatio = d.w + ' / ' + d.h;
    d.el = p;
    kotak.appendChild(p);
    ioPdf.observe(p);
  });
  terapkanLebar();
  halSekarang = 1;
  el('chipHalaman').textContent = 'Hal. 1/' + halaman.length;
}
function terapkanLebar() {
  const s = fitScale * zoom;
  halaman.forEach((d) => { if (d.el) d.el.style.width = (d.w * s) + 'px'; });
}
function ioSiapkan() {
  if (ioPdf) return;
  ioPdf = new IntersectionObserver((entri) => {
    for (const e of entri) {
      const i = Number(e.target.dataset.no) - 1;
      if (halaman[i]) halaman[i].terlihat = e.isIntersecting;
    }
    jadwalRender();
  }, { root: el('penampil'), rootMargin: '60% 0%' });
}

/* =====================================================================
   RENDER HALAMAN (hanya yang terlihat, hemat RAM ponsel)
   ===================================================================== */
function jadwalRender() {
  for (let i = 0; i < halaman.length; i++) {
    const d = halaman[i];
    if (d.terlihat && d.skala !== zoom) antrean.add(i);
  }
  pangkas();
  prosesAntrean();
}
async function prosesAntrean() {
  if (sedangRender) return;
  sedangRender = true;
  try {
    while (antrean.size) {
      let terbaik = -1, jarak = 1e9;
      antrean.forEach((i) => {
        const j = Math.abs(i + 1 - halSekarang);
        if (j < jarak) { jarak = j; terbaik = i; }
      });
      antrean.delete(terbaik);
      await renderHalaman(terbaik);
    }
  } finally { sedangRender = false; }
}
async function renderHalaman(i) {
  const d = halaman[i];
  if (!d || !d.terlihat || !d.el) return;
  if (d.skala === zoom && d.canvas) return;
  if (d.merender) { d.ulang = true; return; }
  d.merender = true;
  try {
    const page = await pdfDoc.getPage(i + 1);
    const skalaCss = fitScale * zoom;
    const dpr = Math.max(1, Math.min(
      window.devicePixelRatio || 1, 2.5,
      4096 / (d.w * skalaCss), 4096 / (d.h * skalaCss)
    ));
    const vp = page.getViewport({ scale: skalaCss * dpr });
    let c = d.canvas;
    if (!c) { c = d.canvas = document.createElement('canvas'); c.className = 'kanvas'; d.el.appendChild(c); }
    c.width = Math.floor(vp.width);
    c.height = Math.floor(vp.height);
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    d.el.classList.add('siap');
    d.skala = zoom;
  } catch (err) {
    console.error('Render halaman ' + (i + 1), err);
    d.skala = 0;
  } finally {
    d.merender = false;
    if (d.ulang) { d.ulang = false; antrean.add(i); prosesAntrean(); }
  }
}
/* Lepas kanvas halaman yang jauh dari posisi baca (hanya jika PDF panjang) */
function pangkas() {
  if (halaman.length <= 12) return;
  halaman.forEach((d, i) => {
    if (Math.abs(i + 1 - halSekarang) > 4 && d.canvas) {
      d.canvas.remove(); d.canvas = null; d.skala = 0;
    }
  });
}

/* =====================================================================
   ZOOM — hanya mempengaruhi PDF, tidak menggeser elemen lain
   ===================================================================== */
function perbaruiZoomTampil() { el('btnZoomReset').textContent = Math.round(zoom * 100) + '%'; }
function setZoom(z2, ax, ay) {
  if (!pdfDoc || !halaman.length) return;
  z2 = Math.min(ZMAX, Math.max(ZMIN, z2));
  const z1 = zoom;
  if (Math.abs(z2 - z1) < 0.001) { perbaruiZoomTampil(); return; }
  const vp = el('penampil');
  const kotak = el('halaman');
  const k = z2 / z1;
  const W = vp.clientWidth;
  const m = Math.max(0, (W - kotak.offsetWidth) / 2);          // margin perataan tengah saat sempit
  const m2 = Math.max(0, (W - kotak.offsetWidth * k) / 2);
  const cx = (ax == null) ? W / 2 : ax;
  const cy = (ay == null) ? vp.clientHeight / 2 : ay;
  const sl = vp.scrollLeft, st = vp.scrollTop;
  zoom = z2;
  terapkanLebar();
  vp.scrollLeft = Math.round(m2 - m + sl + (k - 1) * (cx + sl - m));
  vp.scrollTop = Math.round(st + (k - 1) * (cy + st));
  perbaruiZoomTampil();
  jadwalRender();
}
function sambungGestur() {
  const vp = el('penampil');
  const kotak = el('halaman');

  /* -- cubit dua jari -- */
  vp.addEventListener('touchstart', (e) => {
    if (!pdfDoc) return;
    if (e.touches.length === 2) {
      e.preventDefault();
      const r = vp.getBoundingClientRect();
      const a = e.touches[0], b = e.touches[1];
      pinch = {
        d0: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1,
        z0: zoom, zg: zoom,
        cx: (a.clientX + b.clientX) / 2 - r.left,
        cy: (a.clientY + b.clientY) / 2 - r.top,
      };
      ketukan = null;
    } else if (e.touches.length === 1) {
      ketukan = { x: e.touches[0].clientX, y: e.touches[0].clientY, pindah: false };
    }
  }, { passive: false });

  vp.addEventListener('touchmove', (e) => {
    if (pinch && e.touches.length === 2) {
      e.preventDefault();
      const a = e.touches[0], b = e.touches[1];
      const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1;
      pinch.zg = Math.min(ZMAX, Math.max(ZMIN, pinch.z0 * d / pinch.d0));
      const k = pinch.zg / pinch.z0;
      const m = Math.max(0, (vp.clientWidth - kotak.offsetWidth) / 2);
      kotak.style.transformOrigin = (pinch.cx + vp.scrollLeft - m) + 'px ' + (pinch.cy + vp.scrollTop) + 'px';
      kotak.style.transform = 'scale(' + k + ')';
    } else if (ketukan && e.touches.length === 1) {
      if (Math.hypot(e.touches[0].clientX - ketukan.x, e.touches[0].clientY - ketukan.y) > 12) ketukan.pindah = true;
    }
  }, { passive: false });

  const akhiriPinch = (commit) => {
    const p = pinch;
    pinch = null;
    kotak.style.transform = '';
    kotak.style.transformOrigin = '';
    if (commit && p && p.zg !== p.z0) setZoom(p.zg, p.cx, p.cy);
    else perbaruiZoomTampil();
  };
  vp.addEventListener('touchend', (e) => {
    if (pinch) { akhiriPinch(e.touches.length < 2); return; }
    if (ketukan && e.changedTouches.length === 1 && !ketukan.pindah) {
      const x = e.changedTouches[0].clientX, y = e.changedTouches[0].clientY;
      if (lastTap && Date.now() - lastTap.t < 350 && Math.hypot(x - lastTap.x, y - lastTap.y) < 40) {
        const r = vp.getBoundingClientRect();
        setZoom(zoom > 1.3 ? 1 : 2, x - r.left, y - r.top); // ketuk dua kali: perbesar / kembali
        lastTap = null;
      } else {
        lastTap = { t: Date.now(), x, y };
      }
    }
    ketukan = null;
  });
  vp.addEventListener('touchcancel', () => { akhiriPinch(false); ketukan = null; });

  /* -- ctrl + scroll (komputer) -- */
  vp.addEventListener('wheel', (e) => {
    if (!e.ctrlKey || !pdfDoc) return;
    e.preventDefault();
    const r = vp.getBoundingClientRect();
    setZoom(zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12), e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });

  /* -- indikator halaman aktif -- */
  let raf = false;
  vp.addEventListener('scroll', () => {
    if (raf) return;
    raf = true;
    requestAnimationFrame(() => {
      raf = false;
      if (!halaman.length) return;
      const y = vp.scrollTop + vp.clientHeight * 0.35;
      let i = 0;
      for (let k = 0; k < halaman.length; k++) {
        if (halaman[k].el && halaman[k].el.offsetTop <= y) i = k; else break;
      }
      if (i + 1 !== halSekarang) {
        halSekarang = i + 1;
        el('chipHalaman').textContent = 'Hal. ' + halSekarang + '/' + halaman.length;
        pangkas();
      }
    });
  }, { passive: true });

  /* -- putar layar / ubah ukuran jendela -- */
  let rt = null;
  window.addEventListener('resize', () => {
    clearTimeout(rt);
    rt = setTimeout(() => {
      if (!pdfDoc || !halaman.length) return;
      ukuranFit();
      terapkanLebar();
      jadwalRender();
    }, 250);
  });
}

/* =====================================================================
   FILE PDF — pemilih file & sumber siap
   ===================================================================== */
function pilihFilePdf() {
  return new Promise(async (ok) => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'application/pdf,.pdf';
    inp.onchange = async () => {
      const f = inp.files && inp.files[0];
      if (!f) return ok(null);
      if (!(f.type === 'application/pdf' || /\.pdf$/i.test(f.name))) {
        await bukaModal('File tidak didukung', 'Silakan pilih file dengan format PDF.');
        return ok(null);
      }
      if (CONFIG.simpanPdfLokal) await idbSimpan('soalPdf', f);
      state.pdfNama = f.name;
      simpanState();
      perbaruiPdfInfo();
      ok(f);
    };
    inp.oncancel = () => ok(null);
    inp.click();
  });
}
function perbaruiPdfInfo() {
  el('pdfInfo').textContent = state.pdfNama
    ? state.pdfNama + ' \u2014 tersimpan di perangkat ini \u2713'
    : 'Belum ada file dipilih.';
}
async function siapkanPdf() {
  if (pdfDoc) return true;
  if (!(await pastikanPdfjs())) {
    await bukaModal('Pustaka PDF gagal dimuat',
      'Aplikasi membutuhkan modul pembaca PDF (lib/pdf.min.js).\nPastikan folder lib ikut terunggah, atau periksa koneksi internet lalu muat ulang halaman.');
    return false;
  }
  let alasan = '';
  if (CONFIG.pdfUrl) {
    const r = await muatPdf({ url: CONFIG.pdfUrl });
    if (r.ok) return true;
    try {
      alasan = 'File soal "' + CONFIG.pdfUrl + '" tidak dapat dimuat dari\n' +
        new URL(CONFIG.pdfUrl, location.href).href + '\n(' + r.pesan + ')';
    } catch {
      alasan = 'File soal "' + CONFIG.pdfUrl + '" tidak dapat dimuat (' + r.pesan + ')';
    }
  }
  if (CONFIG.simpanPdfLokal) {
    const file = await idbAmbil('soalPdf');
    if (file) {
      const r = await muatPdf({ blob: file });
      if (r.ok) return true;
    }
  }
  if (location.protocol === 'file:') {
    alasan += (alasan ? '\n\n' : '') +
      'Halaman ini dibuka langsung dari file, bukan dari hosting.\nChrome memblokir pemuatan PDF pada mode ini \u2014 gunakan hosting, atau pilih file soal dari perangkat.';
  }
  const pilih = await bukaModal('File soal belum siap',
    (alasan ? alasan + '\n\n' : '') +
    'Pastikan file PDF soal terunggah di folder yang sama dengan index.html di hosting, dengan nama persis sama seperti pdfUrl di app.js (huruf besar/kecil berpengaruh, tanpa spasi).\n\nAtau pilih file soal dari perangkat ini.',
    [
      { t: 'Pilih file PDF', v: 'pilih', utama: true },
      { t: 'Coba lagi', v: 'ulang' },
      { t: 'Tutup', v: false },
    ]);
  if (pilih === 'pilih') {
    const f = await pilihFilePdf();
    if (f) return (await muatPdf({ blob: f })).ok;
    return false;
  }
  if (pilih === 'ulang') return siapkanPdf();
  return false;
}

/* =====================================================================
   OPSI JAWABAN, PANEL MENGAPUNG, DAFTAR SOAL
   ===================================================================== */
function bangunOpsi() {
  const w = el('opsiWadah');
  w.innerHTML = '';
  OPSI.forEach((h) => {
    const b = document.createElement('button');
    b.textContent = h;
    b.dataset.h = h;
    b.onclick = () => pilihOpsi(h);
    w.appendChild(b);
  });
}
function pilihOpsi(h) {
  const no = state.no;
  const sudah = state.jawaban[no];
  if (sudah === h) delete state.jawaban[no];   // tekan ulang = hapus
  else {
    state.jawaban[no] = h;
    /* lanjut otomatis hanya saat soal sebelumnya kosong (tidak saat merevisi) */
    if (CONFIG.lanjutOtomatis && !sudah && no < N) {
      setTimeout(() => { if (state.no === no) setSoal(no + 1); }, 170);
    }
  }
  simpanState();
  perbaruiOpsi();
  perbaruiProgres();
}
function hapusJawaban() {
  delete state.jawaban[state.no];
  simpanState();
  perbaruiOpsi();
  perbaruiProgres();
}
function setSoal(no) {
  state.no = Math.min(N, Math.max(1, no));
  simpanState();
  perbaruiOpsi();
  perbaruiGrid();
}
function jumlahTerjawab() { return Object.keys(state.jawaban).filter((k) => state.jawaban[k]).length; }
function perbaruiOpsi() {
  const pilih = state.jawaban[state.no];
  el('opsiWadah').querySelectorAll('button').forEach((b) => {
    b.classList.toggle('pilih', b.dataset.h === pilih);
  });
  el('tampilNo').textContent = state.no;
  el('btnPrev').disabled = state.no <= 1;
  el('btnNext').disabled = state.no >= N;
  el('btnHapus').disabled = !pilih;
  el('fabBadge').textContent = state.no;
  el('audioBadge').textContent = state.no;
}
function perbaruiProgres() {
  el('tampilProgres').textContent = jumlahTerjawab() + '/' + N;
  el('gridProgres').textContent = jumlahTerjawab() + ' dari ' + N + ' terjawab';
}
function bukaPanel() {
  const panel = el('panelJawab');
  panel.classList.add('buka');
  el('layarTes').classList.add('panelBuka');
  el('fabJawab').classList.remove('ante');
  /* naikkan kolom zoom agar tidak tertutup panel */
  requestAnimationFrame(() => {
    el('layarTes').style.setProperty('--panelTinggi', panel.offsetHeight + 'px');
  });
  tutupPanelAudio(); // hindari tumpang-tindih dengan panel jawaban
  perbaruiOpsi();
}
function tutupPanel() {
  el('panelJawab').classList.remove('buka');
  el('panelJawab').style.transform = '';
  el('layarTes').classList.remove('panelBuka');
}
function panelTerbuka() { return el('panelJawab').classList.contains('buka'); }

/* seret gagang ke bawah untuk menutup */
function sambungGagang() {
  const gagang = el('panelGenggam');
  const panel = el('panelJawab');
  let tarik = null;
  gagang.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return; // jangan ganggu klik tombol ✕ di gagang
    tarik = { y0: e.clientY, dy: 0 };
    gagang.setPointerCapture(e.pointerId);
    panel.style.transition = 'none';
  });
  gagang.addEventListener('pointermove', (e) => {
    if (!tarik) return;
    tarik.dy = Math.max(0, e.clientY - tarik.y0);
    panel.style.transform = 'translateY(' + tarik.dy + 'px)';
  });
  const lepas = () => {
    if (!tarik) return;
    const dy = tarik.dy;
    tarik = null;
    panel.style.transition = '';
    panel.style.transform = '';
    if (dy > 90) tutupPanel();
  };
  gagang.addEventListener('pointerup', lepas);
  gagang.addEventListener('pointercancel', lepas);
}

/* daftar semua soal */
function bangunGrid() {
  const sel = el('gridSel');
  sel.innerHTML = '';
  for (let i = 1; i <= N; i++) {
    const b = document.createElement('button');
    b.className = 'selSoal';
    b.innerHTML = '<span>' + i + '</span><small>&nbsp;</small>';
    b.onclick = () => { setSoal(i); tutupGrid(); if (!panelTerbuka()) bukaPanel(); };
    sel.appendChild(b);
  }
}
function perbaruiGrid() {
  const sel = el('gridSel');
  sel.querySelectorAll('.selSoal').forEach((b, i) => {
    const jwb = state.jawaban[i + 1];
    b.classList.toggle('isi', !!jwb);
    b.classList.toggle('sekarang', i + 1 === state.no);
    b.querySelector('small').textContent = jwb || '\u00a0';
  });
}
function bukaGrid() { perbaruiGrid(); perbaruiProgres(); el('gridOverlay').hidden = false; }
function tutupGrid() { el('gridOverlay').hidden = true; }

/* =====================================================================
   AUDIO SOAL (opsional) — kartu kecil mengapung yang tidak menutupi PDF
   ===================================================================== */
let daftarAudio = [];   // [{ no, src, judul }]
let audioEl = null;
let audioIdx = -1;
const SVG_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
const SVG_PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>';

function bersihkanAudio(x) {
  if (!x) return null;
  /* toleran terhadap variasi nama kolom: src/file/url, no/nomor/soal */
  const src = x.src || x.file || x.url;
  const no = parseInt(x.no || x.nomor || x.soal, 10);
  if (!src || !(no > 0)) return null;
  return { no, src: String(src), judul: x.judul ? String(x.judul) : '' };
}

async function muatDaftarAudio() {
  daftarAudio = (CONFIG.daftarAudio || []).map(bersihkanAudio).filter(Boolean);
  const qa = new URLSearchParams(location.search).get('audio');
  if (qa) {
    daftarAudio = [{ no: 1, src: qa, judul: 'Audio uji' }];
  } else if (CONFIG.audioManifest) {
    try {
      const r = await fetch(CONFIG.audioManifest, { cache: 'no-store' });
      if (!r.ok) {
        console.warn('Tombol audio disembunyikan: file "' + CONFIG.audioManifest +
          '" tidak dapat dimuat (HTTP ' + r.status + '). Unggah audio.json ke folder yang sama dengan index.html di hosting.');
      } else {
        const d = await r.json();
        const arr = Array.isArray(d) ? d
          : d && Array.isArray(d.audio) ? d.audio
          : d && Array.isArray(d.daftar) ? d.daftar : null;
        if (!arr) {
          console.warn('Tombol audio disembunyikan: isi ' + CONFIG.audioManifest +
            ' harus berupa DAFTAR, contoh: [ { "no": 3, "src": "audio/soal3.mp3" } ]');
        } else {
          const hasil = arr.map(bersihkanAudio).filter(Boolean);
          if (arr.length && !hasil.length) {
            console.warn('Tombol audio disembunyikan: entri di ' + CONFIG.audioManifest +
              ' tidak dikenali. Tiap entri butuh "no" (angka nomor soal) dan "src" (alamat file audio).');
          }
          daftarAudio = daftarAudio.concat(hasil);
        }
      }
    } catch (err) {
      console.warn('Tombol audio disembunyikan: ' + CONFIG.audioManifest +
        ' tidak dapat dibaca (' + ((err && err.message) || err) + ').' +
        (location.protocol === 'file:' ? ' Halaman dibuka langsung dari file — fetch diblokir browser; uji lewat hosting.' : ''));
    }
  }
  daftarAudio.sort((a, b) => a.no - b.no || (a.judul || '').localeCompare(b.judul || ''));
  if (daftarAudio.length) {
    /* konfirmasi di layar awal bahwa daftar audio berhasil dimuat */
    el('infoTes').textContent += ' \u2022 ' + daftarAudio.length + ' audio';
  }
  siapkanAudioUi();
}

function siapkanAudioUi() {
  const ada = daftarAudio.length > 0;
  el('fabAudio').hidden = !ada;
  if (!ada) return;
  const w = el('audioDaftar');
  w.innerHTML = '';
  daftarAudio.forEach((a, i) => {
    const baris = document.createElement('div');
    baris.className = 'audioBaris';
    baris.dataset.i = i;

    const main = document.createElement('button');
    main.className = 'audioMain';
    main.setAttribute('aria-label', 'Putar audio soal ' + a.no);
    main.innerHTML = SVG_PLAY;
    main.onclick = () => putarAudio(i);

    const info = document.createElement('div');
    info.className = 'audioInfo';
    const label = document.createElement('button');
    label.className = 'audioLabel';
    label.title = 'Buka soal nomor ' + a.no;
    label.appendChild(document.createTextNode('Soal ' + a.no));
    if (a.judul) {
      const kecil = document.createElement('small');
      kecil.textContent = a.judul;
      label.appendChild(kecil);
    }
    label.onclick = () => setSoal(a.no);
    const bar = document.createElement('div');
    bar.className = 'audioBar';
    bar.innerHTML = '<i></i>';
    const waktu = document.createElement('span');
    waktu.className = 'audioWaktu';
    waktu.textContent = '\u2013';
    info.appendChild(label);
    info.appendChild(bar);
    info.appendChild(waktu);

    baris.appendChild(main);
    baris.appendChild(info);
    w.appendChild(baris);
  });
}

function bukaPanelAudio() {
  el('panelAudio').classList.add('buka');
  perbaruiAudioUi();
}
function tutupPanelAudio() {
  el('panelAudio').classList.remove('buka');
}

function pastikanAudioEl() {
  if (audioEl) return audioEl;
  audioEl = new Audio();
  audioEl.preload = 'auto';
  audioEl.addEventListener('timeupdate', perbaruiAudioProgres);
  audioEl.addEventListener('playing', perbaruiAudioUi);   // pemutaran benar-benar dimulai
  audioEl.addEventListener('pause', perbaruiAudioUi);
  audioEl.addEventListener('ended', () => perbaruiAudioUi());
  audioEl.addEventListener('error', () => tampilAudioGagal());
  return audioEl;
}
function barisAudio(i) {
  return el('audioDaftar').querySelector('.audioBaris[data-i="' + i + '"]');
}
function putarAudio(i) {
  const a = pastikanAudioEl();
  const b = barisAudio(i);
  if (b) b.classList.remove('gagal');
  if (audioIdx === i && a.currentSrc) {
    if (a.paused) a.play().catch(tampilAudioGagal);
    else a.pause();
    perbaruiAudioUi();
    return;
  }
  a.pause();
  audioIdx = i;
  a.src = daftarAudio[i].src;
  a.play().catch(tampilAudioGagal);
  perbaruiAudioUi();
}
function hentiAudio() {
  if (audioEl) audioEl.pause();
  perbaruiAudioUi();
}
function sedangMainAudio() {
  return !!(audioEl && audioIdx >= 0 && audioEl.currentSrc && !audioEl.paused && !audioEl.ended);
}
function tampilAudioGagal() {
  const b = barisAudio(audioIdx);
  if (b) {
    b.classList.add('gagal');
    const w = b.querySelector('.audioWaktu');
    if (w) w.textContent = 'Gagal dimuat \u2014 cek file di hosting';
  }
  perbaruiAudioUi();
}
function perbaruiAudioUi() {
  el('fabAudio').classList.toggle('main', sedangMainAudio());
  el('audioDaftar').querySelectorAll('.audioBaris').forEach((b) => {
    const i = Number(b.dataset.i);
    const aktif = i === audioIdx && !!(audioEl && audioEl.currentSrc);
    b.classList.toggle('aktif', aktif);
    b.querySelector('.audioMain').innerHTML =
      (aktif && !audioEl.paused && !audioEl.ended) ? SVG_PAUSE : SVG_PLAY;
  });
}
function perbaruiAudioProgres() {
  if (audioIdx < 0) return;
  const b = barisAudio(audioIdx);
  if (!b || !audioEl || !audioEl.currentSrc) return;
  const d = audioEl.duration;
  const pct = d && isFinite(d) ? (audioEl.currentTime / d) * 100 : 0;
  b.querySelector('.audioBar i').style.width = pct + '%';
  const w = b.querySelector('.audioWaktu');
  if (w && w.textContent.indexOf('Gagal') !== 0) {
    w.textContent = fmtWaktu(audioEl.currentTime) + (d && isFinite(d) ? ' / ' + fmtWaktu(d) : '');
  }
}

/* =====================================================================
   TIMER
   ===================================================================== */
function fmtWaktu(dtk) {
  dtk = Math.max(0, Math.round(dtk));
  const h = Math.floor(dtk / 3600), m = Math.floor((dtk % 3600) / 60), s = dtk % 60;
  const dua = (x) => String(x).padStart(2, '0');
  return h ? h + ':' + dua(m) + ':' + dua(s) : m + ':' + dua(s);
}
function sisaDetik() {
  return Math.ceil((CONFIG.durasiMenit * 60000 - (Date.now() - state.mulaiTs)) / 1000);
}
function mulaiTimer() {
  hentikanTimer();
  const t = el('tampilTimer');
  if (!CONFIG.durasiMenit) { t.textContent = '\u221e'; t.className = 'timer'; return; }
  timerId = setInterval(tikTimer, 500);
  tikTimer();
}
function hentikanTimer() { if (timerId) { clearInterval(timerId); timerId = null; } }
function tikTimer() {
  const s = sisaDetik();
  const t = el('tampilTimer');
  if (s <= 0) {
    hentikanTimer();
    t.textContent = '0:00';
    t.className = 'timer kritis';
    waktuHabis();
    return;
  }
  t.textContent = fmtWaktu(s);
  t.className = 'timer' + (s <= 60 ? ' kritis' : s <= 300 ? ' warna' : '');
}
async function waktuHabis() {
  if (state.terkirim || mengirim) return;
  await bukaModal('Waktu habis', 'Waktu pengerjaan telah berakhir.\nJawaban akan dikirim otomatis.');
  kirimJawaban();
}

/* =====================================================================
   KIRIM JAWABAN KE GOOGLE SHEETS (Apps Script doPost)
   ===================================================================== */
function urlScriptSiap() {
  return /^https?:\/\//.test(CONFIG.scriptUrl) && !/GANTI_/i.test(CONFIG.scriptUrl);
}
function susunPayload() {
  const p = { nama: state.nama };
  for (let i = 1; i <= N; i++) p['soal_' + i] = state.jawaban[i] || '-';
  return p;
}
async function kirimJawaban() {
  if (mengirim || state.terkirim) return;
  if (!urlScriptSiap()) {
    await bukaModal('Konfigurasi belum selesai',
      'URL Google Apps Script belum diisi.\n\nBuka app.js, isi CONFIG.scriptUrl dengan URL Web App (berakhiran /exec). Lihat petunjuk.md langkah 3.');
    return;
  }
  mengirim = true;
  modalTunggu('Mengirim jawaban\u2026', 'Mohon tunggu, jangan tutup halaman ini.');
  const body = JSON.stringify(susunPayload());
  const opsi = { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body };
  try {
    const kendali = new AbortController();
    const wkt = setTimeout(() => kendali.abort(), 45000);
    const res = await fetch(CONFIG.scriptUrl, Object.assign({ signal: kendali.signal }, opsi));
    clearTimeout(wkt);
    const teks = await res.text();
    let json;
    try { json = JSON.parse(teks); }
    catch { throw new Error('Respon server bukan JSON. Pastikan Web App Apps Script di-deploy dengan akses "Anyone" dan menggunakan file Code.gs terbaru.'); }
    if (json && json.ok) suksesKirim(json);
    else gagalKirim((json && json.pesan) || 'Server menolak jawaban.');
  } catch (err) {
    const nama = err && err.name;
    if (nama === 'TypeError') {
      /* gangguan jaringan / CORS baca-balasan — coba kirim mode cadangan (no-cors) */
      try {
        await fetch(CONFIG.scriptUrl, Object.assign({ mode: 'no-cors' }, opsi));
        suksesKirim({ ok: true, cadangan: true });
      } catch {
        gagalKirim('Tidak dapat terhubung ke server.\nPeriksa koneksi internet lalu tekan Coba lagi.');
      }
    } else if (nama === 'AbortError') {
      gagalKirim('Waktu tunggu habis. Periksa koneksi internet lalu tekan Coba lagi.');
    } else {
      gagalKirim(err && err.message ? err.message : 'Kesalahan tidak dikenal saat mengirim.');
    }
  } finally { mengirim = false; }
}
async function gagalKirim(pesan) {
  const ulang = await bukaModal('Gagal mengirim', pesan, [
    { t: 'Coba lagi', v: true, utama: true },
    { t: 'Tutup', v: false },
  ]);
  if (ulang) kirimJawaban();
}
function suksesKirim(json) {
  tutupModal();
  state.terkirim = true;
  state.fase = 'hasil';
  simpanState();
  hentikanTimer();
  lepasWakelock();
  tutupPanel();
  tutupPanelAudio();
  hentiAudio();
  tutupGrid();
  tampilHasil(json);
}
async function konfirmasiKirim() {
  const x = jumlahTerjawab();
  const pesan = 'Sudah dijawab : ' + x + ' soal\nBelum dijawab : ' + (N - x) + ' soal\n\nSetelah dikirim, jawaban tidak bisa diubah lagi.';
  const ya = await bukaModal('Kirim jawaban?', pesan, [
    { t: 'Periksa lagi', v: false },
    { t: 'Kirim sekarang', v: true, utama: true },
  ]);
  if (ya) kirimJawaban();
}

/* =====================================================================
   LAYAR HASIL
   ===================================================================== */
function tampilHasil(json) {
  el('hasilNama').textContent = state.nama;
  el('statTerjawab').textContent = jumlahTerjawab() + '/' + N;
  const lewatMs = Date.now() - state.mulaiTs;
  const waktus = CONFIG.durasiMenit ? Math.min(lewatMs, CONFIG.durasiMenit * 60000) : lewatMs;
  el('statWaktu').textContent = fmtWaktu(waktus / 1000);
  const nilai = json && typeof json.nilai === 'number' ? json.nilai : null;
  el('statNilaiBox').hidden = nilai == null;
  el('statGrid').classList.toggle('dua', nilai == null);
  if (nilai != null) el('statNilai').textContent = String(nilai);
  el('hasilCatatan').textContent = json && json.cadangan
    ? 'Terkirim dalam mode cadangan. Silakan cek Google Sheets untuk memastikan data masuk.'
    : nilai != null
      ? 'Nilai dihitung otomatis oleh Google Sheets berdasarkan sheet "Kunci".'
      : 'Hasil lengkap dapat dilihat di Google Sheets.';
  tampilLayar('hasil');
}
function selesai() {
  const nama = state.nama;
  hentiAudio();
  tutupPanelAudio();
  state = stateBaru('');
  simpanState();
  el('inputNama').value = '';
  el('lanjutkanBox').hidden = true;
  hentikanTimer();
  tampilLayar('mulai');
  window.scrollTo(0, 0);
}

/* =====================================================================
   ALUR UTAMA
   ===================================================================== */
function tampilLayar(nama) {
  el('layarMulai').hidden = nama !== 'mulai';
  el('layarTes').hidden = nama !== 'tes';
  el('layarHasil').hidden = nama !== 'hasil';
}
async function mulaiDariAwal() {
  const nama = el('inputNama').value.trim();
  if (!nama) { await bukaModal('Nama kosong', 'Ketik nama kamu dulu ya.'); return; }
  if (state.fase === 'tes' && !state.terkirim && jumlahTerjawabState(state) > 0) {
    const ya = await bukaModal('Mulai tes baru?',
      'Ada tes sebelumnya yang belum selesai.\nMulai baru akan menghapus jawaban lama.',
      [{ t: 'Batal', v: false }, { t: 'Ya, mulai baru', v: true, utama: true }]);
    if (!ya) return;
  }
  state = stateBaru(nama);
  state.fase = 'tes';
  state.mulaiTs = Date.now();
  simpanState();
  await masukTes();
}
function jumlahTerjawabState(s) { return s && s.jawaban ? Object.keys(s.jawaban).filter((k) => s.jawaban[k]).length : 0; }
async function lanjutkan() {
  const nama = el('inputNama').value.trim();
  state.nama = nama || state.nama;
  state.fase = 'tes';
  simpanState();
  await masukTes();
}
function resetMulaiBaru() {
  const nama = el('inputNama').value.trim();
  state = stateBaru(nama);
  simpanState();
  el('lanjutkanBox').hidden = true;
}
async function masukTes() {
  tampilLayar('tes');
  el('tampilNama').textContent = state.nama;
  perbaruiOpsi();
  perbaruiProgres();
  perbaruiGrid();
  perbaruiZoomTampil();
  mulaiTimer();
  mintaWakelock();
  const ok = await siapkanPdf();
  if (!ok) {
    state.fase = 'mulai';
    simpanState();
    hentikanTimer();
    tampilLayar('mulai');
    tampilLanjutkan();
    return;
  }
  if (CONFIG.durasiMenit && sisaDetik() <= 0) waktuHabis();
}
function tampilLanjutkan() {
  const box = el('lanjutkanBox');
  if (state.fase === 'tes' && !state.terkirim && state.mulaiTs) {
    const s = jumlahTerjawabState(state);
    let teks = 'Tes belum selesai \u2014 ' + s + ' soal sudah dijawab';
    if (CONFIG.durasiMenit) {
      const sisa = Math.max(0, sisaDetik());
      teks += ', sisa waktu ' + fmtWaktu(sisa);
    }
    el('lanjutkanInfo').textContent = teks + '.';
    box.hidden = false;
  } else {
    box.hidden = true;
  }
}

/* =====================================================================
   ANTI-REFRESH & LAYAR TETAP NYALA
   ===================================================================== */
window.addEventListener('beforeunload', (e) => {
  if (state && state.fase === 'tes' && !state.terkirim && jumlahTerjawabState(state) > 0) {
    e.preventDefault();
    e.returnValue = '';   // browser menampilkan konfirmasi sebelum muat ulang
  }
});
async function mintaWakelock() {
  try {
    if ('wakeLock' in navigator) {
      wakelock = await navigator.wakeLock.request('screen');
      wakelock.addEventListener('release', () => { wakelock = null; });
    }
  } catch { /* tidak didukung browser — abaikan */ }
}
function lepasWakelock() {
  try { if (wakelock) wakelock.release(); } catch { }
  wakelock = null;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.fase === 'tes' && !state.terkirim && !wakelock) mintaWakelock();
});
/* Cegah zoom native halaman di iOS Safari (supaya elemen lain tidak ikut tergeser) */
['gesturestart', 'gesturechange', 'gestureend'].forEach((t) =>
  document.addEventListener(t, (e) => e.preventDefault(), { passive: false })
);

/* =====================================================================
   INISIALISASI
   ===================================================================== */
function init() {
  state = muatState() || stateBaru('');
  el('judulApp').textContent = CONFIG.judul;
  document.title = CONFIG.judul;
  el('tampilDari').textContent = '/' + N;
  el('infoTes').textContent = N + ' soal \u2022 ' +
    (CONFIG.durasiMenit ? CONFIG.durasiMenit + ' menit' : 'tanpa batas waktu') +
    ' \u2022 pilihan A\u2013E';

  if (CONFIG.pdfUrl) {
    el('pdfPickBox').hidden = true;
  } else {
    el('pdfPickBox').hidden = false;
    perbaruiPdfInfo();
  }
  if (state.nama && state.fase !== 'tes') el('inputNama').value = state.nama;
  tampilLanjutkan();
  if (state.fase === 'tes') el('inputNama').value = state.nama;

  bangunOpsi();
  bangunGrid();
  sambungGestur();
  sambungGagang();

  el('btnMulai').onclick = mulaiDariAwal;
  el('btnLanjut').onclick = lanjutkan;
  el('btnMulaiBaru').onclick = resetMulaiBaru;
  el('btnPilihPdf').onclick = () => { pilihFilePdf(); };
  el('inputNama').addEventListener('keydown', (e) => { if (e.key === 'Enter') mulaiDariAwal(); });

  el('fabJawab').onclick = () => (panelTerbuka() ? tutupPanel() : bukaPanel());
  el('fabAudio').onclick = () => (el('panelAudio').classList.contains('buka') ? tutupPanelAudio() : bukaPanelAudio());
  el('btnTutupAudio').onclick = tutupPanelAudio;
  el('btnTutupPanel').onclick = tutupPanel;
  el('btnPrev').onclick = () => setSoal(state.no - 1);
  el('btnNext').onclick = () => setSoal(state.no + 1);
  el('btnGrid').onclick = bukaGrid;
  el('tampilProgres').onclick = bukaGrid;
  el('btnTutupGrid').onclick = tutupGrid;
  el('btnHapus').onclick = hapusJawaban;
  el('btnKirim').onclick = konfirmasiKirim;
  el('btnSelesai').onclick = selesai;

  el('btnZoomIn').onclick = () => setZoom(zoom * LANGKAH);
  el('btnZoomOut').onclick = () => setZoom(zoom / LANGKAH);
  el('btnZoomReset').onclick = () => setZoom(1);

  muatDaftarAudio();

  tampilLayar('mulai');
}
init();
