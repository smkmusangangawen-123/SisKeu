import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import type { DashboardBackgroundConfig, PermissionKey, UserRole } from '../src/types/finance';
import { calculatePpdbTotals, computePaymentStatus } from '../src/utils/financeRules';
import { buildEffectiveUser, hashPassword, type AuthenticatedUser } from './auth';

const DB_DIR = path.resolve(process.cwd(), 'data');
if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true });
}

const DB_PATH = path.join(DB_DIR, 'siakad_keuangan.db');
export const db = new Database(DB_PATH);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('super_admin', 'bendahara_ppdb', 'bendahara_spp_1', 'bendahara_spp_2', 'bendahara_pengembangan')),
  assigned_campus INTEGER CHECK (assigned_campus IN (1, 2) OR assigned_campus IS NULL),
  nip_niy TEXT NOT NULL DEFAULT '-',
  signature_data TEXT,
  dashboard_background TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS user_permissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission_key TEXT NOT NULL,
  granted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  granted_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, permission_key)
);

CREATE TABLE IF NOT EXISTS school_profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  school_name TEXT NOT NULL,
  foundation_name TEXT NOT NULL DEFAULT 'YAYASAN PENDIDIKAN NUSANTARA',
  npsn TEXT NOT NULL,
  address TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL,
  website TEXT NOT NULL,
  city TEXT NOT NULL,
  headmaster_name TEXT NOT NULL,
  headmaster_nip TEXT NOT NULL,
  main_treasurer_name TEXT NOT NULL,
  main_treasurer_nip TEXT NOT NULL,
  logo_data TEXT,
  headmaster_signature_data TEXT,
  treasurer_signature_data TEXT,
  stamp_data TEXT,
  signature_layout TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS academic_years (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  is_active INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS majors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS classes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  grade_level TEXT NOT NULL,
  major_id INTEGER NOT NULL REFERENCES majors(id) ON DELETE RESTRICT,
  campus INTEGER NOT NULL CHECK (campus IN (1, 2)),
  academic_year_id INTEGER NOT NULL REFERENCES academic_years(id) ON DELETE RESTRICT,
  UNIQUE(name, academic_year_id)
);

CREATE TABLE IF NOT EXISTS students (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nisn TEXT NOT NULL UNIQUE,
  nis TEXT NOT NULL,
  full_name TEXT NOT NULL,
  gender TEXT NOT NULL CHECK (gender IN ('L', 'P')),
  campus INTEGER NOT NULL CHECK (campus IN (1, 2)),
  class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE RESTRICT,
  major_id INTEGER NOT NULL REFERENCES majors(id) ON DELETE RESTRICT,
  academic_year_id INTEGER NOT NULL REFERENCES academic_years(id) ON DELETE RESTRICT,
  parent_name TEXT NOT NULL DEFAULT '-',
  parent_phone TEXT NOT NULL DEFAULT '-',
  is_ppdb_new INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'aktif' CHECK (status IN ('aktif', 'lulus', 'pindah')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS uniform_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  unit_price INTEGER NOT NULL CHECK (unit_price >= 0),
  available_sizes TEXT NOT NULL DEFAULT '["S","M","L","XL","XXL"]',
  is_active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS ppdb_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  academic_year_id INTEGER NOT NULL REFERENCES academic_years(id) ON DELETE RESTRICT,
  total_uniform_amount INTEGER NOT NULL DEFAULT 0,
  scholarship_name TEXT NOT NULL DEFAULT '',
  scholarship_amount INTEGER NOT NULL DEFAULT 0,
  net_bill_amount INTEGER NOT NULL DEFAULT 0,
  paid_amount INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'belum_lunas' CHECK (status IN ('belum_lunas', 'cicilan', 'lunas')),
  notes TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(student_id, academic_year_id)
);

CREATE TABLE IF NOT EXISTS ppdb_order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES ppdb_orders(id) ON DELETE CASCADE,
  uniform_item_id INTEGER NOT NULL REFERENCES uniform_items(id) ON DELETE RESTRICT,
  size TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price INTEGER NOT NULL CHECK (unit_price >= 0),
  subtotal INTEGER NOT NULL CHECK (subtotal >= 0)
);

CREATE TABLE IF NOT EXISTS ppdb_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES ppdb_orders(id) ON DELETE CASCADE,
  amount INTEGER NOT NULL CHECK (amount > 0),
  payment_date TEXT NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'Tunai',
  receipt_no TEXT NOT NULL,
  recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  bill_type TEXT NOT NULL CHECK (bill_type IN ('spp', 'pengembangan')),
  campus INTEGER NOT NULL CHECK (campus IN (1, 2)),
  title TEXT NOT NULL,
  billing_month INTEGER CHECK (billing_month BETWEEN 1 AND 12 OR billing_month IS NULL),
  billing_year INTEGER NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  paid_amount INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'belum_lunas' CHECK (status IN ('belum_lunas', 'cicilan', 'lunas')),
  due_date TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bill_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bill_id INTEGER NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  amount INTEGER NOT NULL CHECK (amount > 0),
  payment_date TEXT NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'Tunai',
  receipt_no TEXT NOT NULL,
  recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS activity_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_name TEXT NOT NULL,
  role TEXT NOT NULL,
  action TEXT NOT NULL,
  module TEXT NOT NULL,
  details TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  voucher_no TEXT NOT NULL UNIQUE,
  expense_scope TEXT NOT NULL CHECK (expense_scope IN ('ppdb', 'spp_1', 'spp_2', 'pengembangan')),
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  recipient_name TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  expense_date TEXT NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'Tunai',
  notes TEXT NOT NULL DEFAULT '',
  recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  recorded_by_name TEXT NOT NULL,
  recorded_by_nip TEXT NOT NULL DEFAULT '-',
  recorded_by_role TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

function loadDefaultCrestDataUri(): string | null {
  try {
    const logoPath = path.resolve(process.cwd(), 'public/assets/logo-sekolah.png');
    if (!fs.existsSync(logoPath)) return null;
    const buf = fs.readFileSync(logoPath);
    return `data:image/png;base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

function seedSampleExpenses(): void {
  const existingCount = (db.prepare('SELECT COUNT(*) as c FROM expenses').get() as { c: number }).c;
  if (existingCount > 0) return;

  const users = db
    .prepare('SELECT id, username, name, nip_niy, role FROM users')
    .all() as { id: number; username: string; name: string; nip_niy: string; role: string }[];
  const byRole = new Map(users.map((u) => [u.role, u]));

  const insertExp = db.prepare(`
    INSERT INTO expenses (
      voucher_no, expense_scope, category, title, recipient_name, amount,
      expense_date, payment_method, notes, recorded_by, recorded_by_name,
      recorded_by_nip, recorded_by_role
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const ppdbUser = byRole.get('bendahara_ppdb');
  const spp1User = byRole.get('bendahara_spp_1');
  const spp2User = byRole.get('bendahara_spp_2');
  const pengUser = byRole.get('bendahara_pengembangan');

  const seeds = [
    {
      voucherNo: 'BKK-PPDB-202608-001',
      scope: 'ppdb',
      category: 'Pengadaan Seragam / Vendor',
      title: 'Pembayaran DP Konveksi Seragam Batik & Olahraga Gelombang 1',
      recipientName: 'CV Konveksi Mandiri Blora',
      amount: 1750000,
      date: '2026-08-05',
      method: 'Transfer Bank',
      notes: 'Pelunasan tahap 1 pengadaan 35 stel seragam siswa baru.',
      user: ppdbUser,
    },
    {
      voucherNo: 'BKK-SPP1-202608-001',
      scope: 'spp_1',
      category: 'Pemeliharaan & Listrik/Internet',
      title: 'Pembayaran Tagihan Listrik & Internet Fiber Kampus 1 Bulan Agustus',
      recipientName: 'PLN & Telkom Indonesia (Kampus 1)',
      amount: 1250000,
      date: '2026-08-14',
      method: 'Transfer Bank',
      notes: 'Operasional rutin lab komputer dan ruang kelas Kampus 1.',
      user: spp1User,
    },
    {
      voucherNo: 'BKK-SPP2-202608-001',
      scope: 'spp_2',
      category: 'Perlengkapan & ATK',
      title: 'Pengadaan Kertas HVS, Tinta Printer & ATK Administrasi Kampus 2',
      recipientName: 'Toko Alat Tulis Sejahtera',
      amount: 650000,
      date: '2026-08-16',
      method: 'Tunai',
      notes: 'Kebutuhan cetak administrasi dan ujian Kampus 2.',
      user: spp2User,
    },
    {
      voucherNo: 'BKK-DEV-202608-001',
      scope: 'pengembangan',
      category: 'Sarana & Prasarana',
      title: 'Peremajaan Switch Gigabit & Kabel Jaringan Lab TKJ',
      recipientName: 'PT Jaringan Edukasi Nusantara',
      amount: 2400000,
      date: '2026-08-20',
      method: 'Transfer Bank',
      notes: 'Peningkatan infrastruktur jaringan praktikum jurusan TKJ & RPL.',
      user: pengUser,
    },
  ];

  for (const s of seeds) {
    insertExp.run(
      s.voucherNo,
      s.scope,
      s.category,
      s.title,
      s.recipientName,
      s.amount,
      s.date,
      s.method,
      s.notes,
      s.user?.id ?? null,
      s.user?.name ?? 'Bendahara Sekolah',
      s.user?.nip_niy ?? '-',
      s.user?.role ?? 'super_admin'
    );
  }
}

export function initDatabase(): void {
  const hadExpensesTable = Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='expenses'").get()
  );
  db.exec(SCHEMA_SQL);

  // Idempotent migration for existing databases adding users.dashboard_background
  const userCols = db.prepare('PRAGMA table_info(users)').all() as { name: string }[];
  if (!userCols.some((c) => c.name === 'dashboard_background')) {
    db.exec('ALTER TABLE users ADD COLUMN dashboard_background TEXT');
  }

  // Idempotent migration for existing databases adding school_profile.signature_layout
  const schoolCols = db.prepare('PRAGMA table_info(school_profile)').all() as { name: string }[];
  if (!schoolCols.some((c) => c.name === 'signature_layout')) {
    db.exec('ALTER TABLE school_profile ADD COLUMN signature_layout TEXT');
  }

  const userCount = (db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }).c;
  if (userCount > 0) {
    if (!hadExpensesTable) {
      seedSampleExpenses();
    }
    const currentSchool = db
      .prepare('SELECT school_name FROM school_profile WHERE id = 1')
      .get() as { school_name?: string } | undefined;
    if (currentSchool?.school_name === 'SMK NUSANTARA TERPADU') {
      const newLogo = loadDefaultCrestDataUri();
      db.prepare(`
        UPDATE school_profile
        SET school_name = ?,
            foundation_name = ?,
            address = ?,
            email = ?,
            website = ?,
            city = ?,
            logo_data = COALESCE(?, logo_data),
            updated_at = datetime('now')
        WHERE id = 1
      `).run(
        'SMK Muhammadiyah Ngawen',
        'MAJLIS DIKDASMEN PIMPINAN CABANG MUHAMMADIYAH NGAWEN',
        'Jl. Raya Ngawen No. 45 (Kampus 1) & Jl. Merdeka Timur No. 12 (Kampus 2), Blora',
        'keuangan@smkmuhngawen.sch.id',
        'https://smkmuhngawen.sch.id',
        'Blora',
        newLogo
      );
    }
    return;
  }

  const seedTx = db.transaction(() => {
    const defaultLogo = loadDefaultCrestDataUri();

    db.prepare(`
      INSERT INTO school_profile (
        id, school_name, foundation_name, npsn, address, phone, email, website, city,
        headmaster_name, headmaster_nip, main_treasurer_name, main_treasurer_nip, logo_data
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'SMK Muhammadiyah Ngawen',
      'MAJLIS DIKDASMEN PIMPINAN CABANG MUHAMMADIYAH NGAWEN',
      '20407128',
      'Jl. Raya Ngawen No. 45 (Kampus 1) & Jl. Merdeka Timur No. 12 (Kampus 2), Blora',
      '(0296) 548291',
      'keuangan@smkmuhngawen.sch.id',
      'https://smkmuhngawen.sch.id',
      'Blora',
      'Drs. H. Ahmad Hidayat, M.Pd.',
      'NIP. 19680412 199403 1 008',
      'Sri Wahyuni, S.E., Ak.',
      'NIY. 20120701 014',
      defaultLogo
    );

    const insertUser = db.prepare(`
      INSERT INTO users (username, name, email, password_hash, role, assigned_campus, nip_niy)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    const adminId = insertUser.run(
      'superadmin',
      'Budi Santoso, S.Kom.',
      'admin@smknusantara.sch.id',
      hashPassword('admin123'),
      'super_admin',
      null,
      'NIY. 20100101 001'
    ).lastInsertRowid as number;

    const b1Id = insertUser.run(
      'bendahara_ppdb',
      'Rina Kusumawati, S.Pd.',
      'ppdb@smknusantara.sch.id',
      hashPassword('bendahara123'),
      'bendahara_ppdb',
      null,
      'NIY. 20150712 009'
    ).lastInsertRowid as number;

    const b2Id = insertUser.run(
      'bendahara_spp1',
      'Dewi Sartika, S.E.',
      'spp1@smknusantara.sch.id',
      hashPassword('bendahara123'),
      'bendahara_spp_1',
      1,
      'NIY. 20160304 011'
    ).lastInsertRowid as number;

    const b3Id = insertUser.run(
      'bendahara_spp2',
      'Agus Pratomo, S.E.',
      'spp2@smknusantara.sch.id',
      hashPassword('bendahara123'),
      'bendahara_spp_2',
      2,
      'NIY. 20180819 017'
    ).lastInsertRowid as number;

    const b4Id = insertUser.run(
      'bendahara_pengembangan',
      'Hendra Wijaya, S.Ak.',
      'pengembangan@smknusantara.sch.id',
      hashPassword('bendahara123'),
      'bendahara_pengembangan',
      null,
      'NIY. 20190115 022'
    ).lastInsertRowid as number;

    // Academic years
    db.prepare('INSERT INTO academic_years (name, is_active) VALUES (?, ?)').run('2025/2026', 0);
    const activeYearId = db
      .prepare('INSERT INTO academic_years (name, is_active) VALUES (?, ?)')
      .run('2026/2027', 1).lastInsertRowid as number;

    // Majors
    const tkjId = db.prepare('INSERT INTO majors (code, name) VALUES (?, ?)').run('TKJ', 'Teknik Komputer & Jaringan').lastInsertRowid as number;
    const rplId = db.prepare('INSERT INTO majors (code, name) VALUES (?, ?)').run('RPL', 'Rekayasa Perangkat Lunak').lastInsertRowid as number;
    const aklId = db.prepare('INSERT INTO majors (code, name) VALUES (?, ?)').run('AKL', 'Akuntansi & Keuangan Lembaga').lastInsertRowid as number;

    // Classes (Kampus 1 & Kampus 2)
    const insertClass = db.prepare(
      'INSERT INTO classes (name, grade_level, major_id, campus, academic_year_id) VALUES (?, ?, ?, ?, ?)'
    );
    const cXTKJ1 = insertClass.run('X TKJ 1', 'X', tkjId, 1, activeYearId).lastInsertRowid as number;
    const cXRPL1 = insertClass.run('X RPL 1', 'X', rplId, 1, activeYearId).lastInsertRowid as number;
    const cXITKJ1 = insertClass.run('XI TKJ 1', 'XI', tkjId, 1, activeYearId).lastInsertRowid as number;
    const cXAKL1 = insertClass.run('X AKL 1', 'X', aklId, 2, activeYearId).lastInsertRowid as number;
    const cXIAKL1 = insertClass.run('XI AKL 1', 'XI', aklId, 2, activeYearId).lastInsertRowid as number;
    const cXIIRPL2 = insertClass.run('XII RPL 2', 'XII', rplId, 2, activeYearId).lastInsertRowid as number;

    // Students across Kampus 1 & 2
    const insertStudent = db.prepare(`
      INSERT INTO students (
        nisn, nis, full_name, gender, campus, class_id, major_id, academic_year_id,
        parent_name, parent_phone, is_ppdb_new, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'aktif')
    `);

    const studentsData = [
      ['0091001001', '261001', 'Aditya Pratama', 'L', 1, cXTKJ1, tkjId, 'Bambang Pratama', '081234560001', 1],
      ['0091001002', '261002', 'Nadia Putri Lestari', 'P', 1, cXTKJ1, tkjId, 'Siti Lestari', '081234560002', 1],
      ['0091001003', '261003', 'Rizky Maulana', 'L', 1, cXRPL1, rplId, 'Hasanudin', '081234560003', 1],
      ['0091001004', '261004', 'Aulia Rahmawati', 'P', 1, cXRPL1, rplId, 'Supriyatno', '081234560004', 1],
      ['0081002001', '251011', 'Fajar Nugroho', 'L', 1, cXITKJ1, tkjId, 'Sumarno', '081234560005', 0],
      ['0081002002', '251012', 'Intan Permata Sari', 'P', 1, cXITKJ1, tkjId, 'Yulianto', '081234560006', 0],
      ['0092001001', '262001', 'Salsabila Az-Zahra', 'P', 2, cXAKL1, aklId, 'Muhamad Yusuf', '081234560007', 1],
      ['0092001002', '262002', 'Dimas Wahyudi', 'L', 2, cXAKL1, aklId, 'Tono Wahyudi', '081234560008', 1],
      ['0082002001', '252015', 'Citra Dewi Anggraini', 'P', 2, cXIAKL1, aklId, 'Slamet Riyadi', '081234560009', 0],
      ['0082002002', '252016', 'Bagas Saputra', 'L', 2, cXIAKL1, aklId, 'Darmawan', '081234560010', 0],
      ['0072003001', '242022', 'Putri Maharani', 'P', 2, cXIIRPL2, rplId, 'Sutrisno', '081234560011', 0],
      ['0072003002', '242023', 'Farhan Ramadhan', 'L', 2, cXIIRPL2, rplId, 'Zainal Abidin', '081234560012', 0],
    ] as const;

    const studentIds: { id: number; campus: 1 | 2; isPpdb: number }[] = [];
    for (const s of studentsData) {
      const id = insertStudent.run(
        s[0], s[1], s[2], s[3], s[4], s[5], s[6], activeYearId, s[7], s[8], s[9]
      ).lastInsertRowid as number;
      studentIds.push({ id, campus: s[4], isPpdb: s[9] });
    }

    // Uniform Items
    const insertUniform = db.prepare(
      'INSERT INTO uniform_items (name, unit_price, available_sizes) VALUES (?, ?, ?)'
    );
    const uOlahraga = insertUniform.run('Seragam Olahraga', 185000, JSON.stringify(['S', 'M', 'L', 'XL', 'XXL'])).lastInsertRowid as number;
    const uBatik = insertUniform.run('Seragam Batik Sekolah', 165000, JSON.stringify(['S', 'M', 'L', 'XL', 'XXL'])).lastInsertRowid as number;
    const uAlmamater = insertUniform.run('Jas Almamater', 240000, JSON.stringify(['S', 'M', 'L', 'XL', 'XXL'])).lastInsertRowid as number;
    const uPraktik = insertUniform.run('Seragam Praktik Kejuruan', 210000, JSON.stringify(['S', 'M', 'L', 'XL', 'XXL'])).lastInsertRowid as number;
    const uAtribut = insertUniform.run('Paket Atribut (Topi, Dasi, Sabuk, Bed)', 95000, JSON.stringify(['All Size'])).lastInsertRowid as number;

    // Seed PPDB Orders for new students
    const ppdbSeeds = [
      {
        studentId: studentIds[0].id,
        items: [
          { uniformItemId: uOlahraga, size: 'L', quantity: 1, unitPrice: 185000 },
          { uniformItemId: uBatik, size: 'L', quantity: 1, unitPrice: 165000 },
          { uniformItemId: uAlmamater, size: 'L', quantity: 1, unitPrice: 240000 },
          { uniformItemId: uAtribut, size: 'All Size', quantity: 1, unitPrice: 95000 },
        ],
        scholarshipName: 'Beasiswa Prestasi Akademik',
        scholarshipAmount: 200000,
        paidAmount: 485000,
      },
      {
        studentId: studentIds[1].id,
        items: [
          { uniformItemId: uOlahraga, size: 'M', quantity: 1, unitPrice: 185000 },
          { uniformItemId: uBatik, size: 'M', quantity: 1, unitPrice: 165000 },
          { uniformItemId: uAlmamater, size: 'M', quantity: 1, unitPrice: 240000 },
          { uniformItemId: uPraktik, size: 'M', quantity: 1, unitPrice: 210000 },
          { uniformItemId: uAtribut, size: 'All Size', quantity: 1, unitPrice: 95000 },
        ],
        scholarshipName: 'Potongan Gelombang 1',
        scholarshipAmount: 150000,
        paidAmount: 400000,
      },
      {
        studentId: studentIds[2].id,
        items: [
          { uniformItemId: uOlahraga, size: 'XL', quantity: 1, unitPrice: 185000 },
          { uniformItemId: uBatik, size: 'XL', quantity: 1, unitPrice: 165000 },
          { uniformItemId: uAlmamater, size: 'XL', quantity: 1, unitPrice: 240000 },
        ],
        scholarshipName: '',
        scholarshipAmount: 0,
        paidAmount: 0,
      },
      {
        studentId: studentIds[6].id,
        items: [
          { uniformItemId: uOlahraga, size: 'M', quantity: 1, unitPrice: 185000 },
          { uniformItemId: uBatik, size: 'M', quantity: 1, unitPrice: 165000 },
          { uniformItemId: uAlmamater, size: 'M', quantity: 1, unitPrice: 240000 },
          { uniformItemId: uAtribut, size: 'All Size', quantity: 1, unitPrice: 95000 },
        ],
        scholarshipName: 'Beasiswa KIP / Yatim',
        scholarshipAmount: 350000,
        paidAmount: 335000,
      },
    ];

    const insertOrder = db.prepare(`
      INSERT INTO ppdb_orders (
        student_id, academic_year_id, total_uniform_amount, scholarship_name,
        scholarship_amount, net_bill_amount, paid_amount, status, notes, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertOrderItem = db.prepare(`
      INSERT INTO ppdb_order_items (order_id, uniform_item_id, size, quantity, unit_price, subtotal)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertPpdbPay = db.prepare(`
      INSERT INTO ppdb_payments (order_id, amount, payment_date, payment_method, receipt_no, recorded_by, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    ppdbSeeds.forEach((seed, index) => {
      const totals = calculatePpdbTotals(seed.items, seed.scholarshipAmount);
      const status = computePaymentStatus(totals.netBillAmount, seed.paidAmount);
      const orderId = insertOrder.run(
        seed.studentId,
        activeYearId,
        totals.totalUniformAmount,
        seed.scholarshipName,
        totals.appliedScholarship,
        totals.netBillAmount,
        seed.paidAmount,
        status,
        'Pendaftaran PPDB Gelombang 1',
        b1Id
      ).lastInsertRowid as number;

      for (const item of seed.items) {
        insertOrderItem.run(
          orderId,
          item.uniformItemId,
          item.size,
          item.quantity,
          item.unitPrice,
          item.quantity * item.unitPrice
        );
      }

      if (seed.paidAmount > 0) {
        insertPpdbPay.run(
          orderId,
          seed.paidAmount,
          '2026-07-15',
          index % 2 === 0 ? 'Transfer Bank' : 'Tunai',
          `PPDB-2026-00${index + 1}`,
          b1Id,
          'Pembayaran awal seragam PPDB'
        );
      }
    });

    // Seed SPP & Pengembangan Bills for all students
    const insertBill = db.prepare(`
      INSERT INTO bills (
        student_id, bill_type, campus, title, billing_month, billing_year,
        amount, paid_amount, status, due_date, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertBillPay = db.prepare(`
      INSERT INTO bill_payments (bill_id, amount, payment_date, payment_method, receipt_no, recorded_by, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    const sppMonths = [
      { m: 7, name: 'Juli 2026', due: '2026-07-20' },
      { m: 8, name: 'Agustus 2026', due: '2026-08-20' },
      { m: 9, name: 'September 2026', due: '2026-09-20' },
    ];

    studentIds.forEach((st, idx) => {
      const sppCreator = st.campus === 1 ? b2Id : b3Id;
      const sppNominal = st.campus === 1 ? 350000 : 325000;

      sppMonths.forEach((mon, mIdx) => {
        let paid = 0;
        if (mIdx === 0) paid = sppNominal;
        else if (mIdx === 1 && idx % 2 === 0) paid = sppNominal;
        else if (mIdx === 1 && idx % 3 === 0) paid = 150000;

        const status = computePaymentStatus(sppNominal, paid);
        const billId = insertBill.run(
          st.id,
          'spp',
          st.campus,
          `SPP ${mon.name}`,
          mon.m,
          2026,
          sppNominal,
          paid,
          status,
          mon.due,
          sppCreator
        ).lastInsertRowid as number;

        if (paid > 0) {
          insertBillPay.run(
            billId,
            paid,
            `2026-0${mon.m}-12`,
            idx % 2 === 0 ? 'Transfer Bank' : 'Tunai',
            `SPP-K${st.campus}-${mon.m}-${100 + idx}`,
            sppCreator,
            `Pembayaran SPP ${mon.name}`
          );
        }
      });

      // Dana Pengembangan
      const pengNominal = st.isPpdb ? 2500000 : 1200000;
      const pengPaid = idx % 3 === 0 ? pengNominal : idx % 2 === 0 ? 1000000 : 0;
      const pengStatus = computePaymentStatus(pengNominal, pengPaid);
      const pengId = insertBill.run(
        st.id,
        'pengembangan',
        st.campus,
        st.isPpdb ? 'Dana Pengembangan Gedung & Lab TA 2026/2027' : 'Dana Kegiatan & Praktikum TA 2026/2027',
        7,
        2026,
        pengNominal,
        pengPaid,
        pengStatus,
        '2026-10-30',
        b4Id
      ).lastInsertRowid as number;

      if (pengPaid > 0) {
        insertBillPay.run(
          pengId,
          pengPaid,
          '2026-07-25',
          'Transfer Bank',
          `DEV-2026-${200 + idx}`,
          b4Id,
          'Pembayaran Dana Pengembangan'
        );
      }
    });

    // Seed initial activity logs
    const insertLog = db.prepare(`
      INSERT INTO activity_logs (user_id, user_name, role, action, module, details)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    insertLog.run(adminId, 'Budi Santoso, S.Kom.', 'super_admin', 'INIT_SYSTEM', 'Master Data', 'Inisialisasi sistem keuangan terpadu Kampus 1 & Kampus 2.');
    insertLog.run(b1Id, 'Rina Kusumawati, S.Pd.', 'bendahara_ppdb', 'CREATE_PPDB_ORDER', 'PPDB', 'Mencatat pesanan seragam & beasiswa 4 siswa baru PPDB.');
    insertLog.run(b2Id, 'Dewi Sartika, S.E.', 'bendahara_spp_1', 'GENERATE_SPP', 'SPP Kampus 1', 'Menerbitkan tagihan SPP Juli-September 2026 Kampus 1.');
    insertLog.run(b3Id, 'Agus Pratomo, S.E.', 'bendahara_spp_2', 'GENERATE_SPP', 'SPP Kampus 2', 'Menerbitkan tagihan SPP Juli-September 2026 Kampus 2.');
    insertLog.run(b4Id, 'Hendra Wijaya, S.Ak.', 'bendahara_pengembangan', 'CREATE_BILL', 'Pengembangan', 'Menerbitkan tagihan Dana Pengembangan & Kegiatan TA 2026/2027.');
  });

  seedTx();
  seedSampleExpenses();
}

export function loadUserById(userId: number): AuthenticatedUser | null {
  const row = db
    .prepare(
      `SELECT id, username, name, email, role, assigned_campus, nip_niy, dashboard_background, is_active
       FROM users WHERE id = ?`
    )
    .get(userId) as
    | {
        id: number;
        username: string;
        name: string;
        email: string;
        role: UserRole;
        assigned_campus: number | null;
        nip_niy: string;
        dashboard_background: string | null;
        is_active: number;
      }
    | undefined;

  if (!row || row.is_active !== 1) return null;

  let dashboardBackground: DashboardBackgroundConfig | null = null;
  if (row.dashboard_background) {
    try {
      dashboardBackground = JSON.parse(row.dashboard_background) as DashboardBackgroundConfig;
    } catch {
      dashboardBackground = null;
    }
  }

  const permRows = db
    .prepare('SELECT permission_key FROM user_permissions WHERE user_id = ?')
    .all(row.id) as { permission_key: PermissionKey }[];

  return buildEffectiveUser(
    {
      ...row,
      dashboardBackground,
    },
    permRows.map((p) => p.permission_key)
  );
}

export function logActivity(
  user: { id: number; name: string; role: string },
  action: string,
  module: string,
  details: string
): void {
  db.prepare(
    `INSERT INTO activity_logs (user_id, user_name, role, action, module, details)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(user.id, user.name, user.role, action, module, details);
}
