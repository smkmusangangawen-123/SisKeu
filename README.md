# SIAKAD Keuangan Sekolah

Sistem informasi manajemen keuangan dan tagihan siswa terpadu multi-kampus (**SMK Muhammadiyah Ngawen**) berbasis React, TypeScript, Tailwind CSS, Express, dan SQLite (`better-sqlite3`).

## Fitur Utama

- **Autentikasi & RBAC Dinamis**: Peran `Super Admin` dan `Bendahara` (PPDB, SPP Kampus 1, SPP Kampus 2, Dana Pengembangan) dengan delegasi modul dinamis dan penguncian akses per kampus.
- **Modul Keuangan Terpadu**: Pengelolaan tagihan & pembayaran PPDB/Seragam, SPP bulanan Kampus 1 & 2, serta Dana Pengembangan.
- **Master Data & Tagihan Admin**: Manajemen akun staf, jurusan, kelas, data siswa (tambah, edit, hapus, export `.xlsx`), kop surat & TTD digital, serta pengelolaan tagihan siswa khusus Super Admin.
- **Import & Export Excel**: Upload massal data siswa dan tagihan dengan validasi sebelum menimpa data lama, serta export laporan resmi ke format **PDF**, **Excel (.xlsx)**, dan **Word (.docx)**.
- **Kustomisasi Tampilan**: Pengaturan background dashboard per pengguna (tema gelap, tema terang soft, warna solid, atau gambar kustom).

## Persyaratan

- Node.js 20+ (disarankan Node.js 22 LTS)
- npm atau bun

## Instalasi & Menjalankan Secara Lokal

1. Salin berkas konfigurasi lingkungan:
   ```bash
   cp .env.example .env
   ```
   Ubah nilai `SESSION_SECRET` pada `.env` dengan string acak yang kuat.

2. Install dependensi:
   ```bash
   npm install
   ```

3. Jalankan mode pengembangan (`http://localhost:3000`):
   ```bash
   npm run dev
   ```
   Database SQLite akan otomatis dibuat dan diinisialisasi di folder `data/siakad_keuangan.db` saat server pertama kali dijalankan.

4. Build untuk produksi:
   ```bash
   npm run build
   NODE_ENV=production npx tsx server.ts
   ```

## Skrip Tambahan

- `npm run lint` — Pemeriksaan tipe TypeScript (`tsc --noEmit`)
- `npm test` — Menjalankan unit test aturan keuangan dan tema (`tsx --test`)
- `npm run build` — Membangun bundle frontend produksi ke folder `dist/`
