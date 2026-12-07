import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  EXPENSE_SCOPE_LABELS,
  type CampusNumber,
  type DashboardBackgroundConfig,
  type ExpenseScope,
  type PaymentStatus,
  type PermissionKey,
  type PpdbOrderItemInput,
  type ReportScope,
  type UserRole,
} from './src/types/finance';
import {
  calculatePpdbTotals,
  canAccessExpenseScope,
  canAccessReportScope,
  canManageAdminBills,
  computePaymentStatus,
  getAllowedExpenseScopes,
  resolveEffectivePermissions,
} from './src/utils/financeRules';
import { normalizeSignatureLayout } from './src/utils/signatureLayout';
import {
  assertCampusAccess,
  createAuthMiddleware,
  hashPassword,
  requirePermission,
  signAuthToken,
  verifyPassword,
} from './server/auth';
import { db, initDatabase, loadUserById, logActivity, SCHEMA_SQL } from './server/db';
import {
  buildBillTemplateBuffer,
  buildPpdbOrderTemplateBuffer,
  buildStudentTemplateBuffer,
  buildUniformCatalogTemplateBuffer,
  exportPpdbOrdersBuffer,
  exportStudentsBuffer,
  exportUniformCatalogBuffer,
  importBillsFromBuffer,
  importPpdbOrdersFromBuffer,
  importStudentsFromBuffer,
  importUniformCatalogFromBuffer,
} from './server/excel';
import {
  generateReportDocxBuffer,
  generateReportExcelBuffer,
  generateReportPdfBuffer,
  getSchoolProfile,
  queryIntegratedReport,
} from './server/reports';
import {
  generateExpenseRecapExcelBuffer,
  generateExpenseRecapPdfBuffer,
  generateExpenseReceiptPdfBuffer,
  generateNextVoucherNo,
  getExpenseById,
  queryExpenses,
  type ExpenseFilterParams,
} from './server/expenses';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

initDatabase();

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
});

app.use(express.json({ limit: '8mb' }));

const requireAuth = createAuthMiddleware(loadUserById);

function parsePositiveInt(val: unknown): number | null {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function requireSuperAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.user || !canManageAdminBills(req.user.role)) {
    res.status(403).json({
      error: 'Akses ditolak: Fitur edit dan hapus tagihan hanya tersedia untuk peran Super Admin.',
    });
    return;
  }
  next();
}

// Health & Public School Info (for Login Screen)
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ ok: true });
});

app.get('/api/public/school', (_req: Request, res: Response) => {
  const profile = getSchoolProfile();
  res.json({
    schoolName: profile.schoolName,
    foundationName: profile.foundationName,
    city: profile.city,
    logoData: profile.logoData,
  });
});

// Auth Routes
app.post('/api/auth/login', (req: Request, res: Response) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');

  if (!username || !password) {
    res.status(400).json({ error: 'Username dan password wajib diisi.' });
    return;
  }

  const row = db
    .prepare(
      `SELECT id, username, name, email, password_hash, role, assigned_campus, nip_niy, is_active
       FROM users WHERE username = ? OR email = ? LIMIT 1`
    )
    .get(username, username) as
    | {
        id: number;
        username: string;
        name: string;
        email: string;
        password_hash: string;
        role: UserRole;
        assigned_campus: number | null;
        nip_niy: string;
        is_active: number;
      }
    | undefined;

  if (!row || row.is_active !== 1 || !verifyPassword(password, row.password_hash)) {
    res.status(401).json({ error: 'Username atau password salah, atau akun dinonaktifkan.' });
    return;
  }

  const user = loadUserById(row.id);
  if (!user) {
    res.status(401).json({ error: 'Akun tidak valid.' });
    return;
  }

  const token = signAuthToken(user.id);
  logActivity(user, 'LOGIN', 'Auth', `Pengguna ${user.username} masuk ke sistem.`);

  res.json({ token, user });
});

app.get('/api/auth/me', requireAuth, (req: Request, res: Response) => {
  res.json({ user: req.user });
});

app.post('/api/auth/logout', requireAuth, (req: Request, res: Response) => {
  if (req.user) {
    logActivity(req.user, 'LOGOUT', 'Auth', `Pengguna ${req.user.username} keluar dari sistem.`);
  }
  res.json({ ok: true });
});

app.put('/api/profile/background', requireAuth, (req: Request, res: Response) => {
  const user = req.user!;
  const body = req.body || {};

  if (body.reset === true) {
    db.prepare('UPDATE users SET dashboard_background = NULL WHERE id = ?').run(user.id);
    logActivity(user, 'UPDATE_DASHBOARD_BG', 'Tampilan', 'Mereset background dashboard ke pengaturan default.');
    res.json({ dashboardBackground: null });
    return;
  }

  const mode = body.mode;
  if (mode !== 'preset' && mode !== 'solid' && mode !== 'image') {
    res.status(400).json({ error: 'Mode background tidak valid.' });
    return;
  }

  const config: DashboardBackgroundConfig = {
    mode,
    showOrbs: body.showOrbs !== false,
  };

  if (mode === 'preset') {
    config.presetId = String(body.presetId || 'midnight-slate').slice(0, 60);
  } else if (mode === 'solid') {
    const color = String(body.solidColor || '#0f172a').trim();
    if (!/^#[0-9a-fA-F]{6}$/.test(color)) {
      res.status(400).json({ error: 'Format warna hex tidak valid (contoh: #0f172a).' });
      return;
    }
    config.solidColor = color;
  } else if (mode === 'image') {
    const img = String(body.imageData || '').trim();
    const isDataImage = /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(img);
    const isSafeUrl = /^https?:\/\/.+/i.test(img) || img.startsWith('/assets/');
    if (!img || (!isDataImage && !isSafeUrl)) {
      res.status(400).json({
        error: 'Gambar background harus berupa unggahan gambar (PNG/JPG/WEBP) atau URL http/https yang valid.',
      });
      return;
    }
    if (img.length > 4_000_000) {
      res.status(413).json({ error: 'Ukuran gambar terlalu besar. Maksimal sekitar 2.5 MB.' });
      return;
    }
    config.imageData = img;
    const opacity = Number(body.overlayOpacity);
    config.overlayOpacity = Number.isFinite(opacity)
      ? Math.max(0, Math.min(85, Math.round(opacity)))
      : 55;
  }

  db.prepare('UPDATE users SET dashboard_background = ? WHERE id = ?').run(
    JSON.stringify(config),
    user.id
  );
  logActivity(
    user,
    'UPDATE_DASHBOARD_BG',
    'Tampilan',
    `Mengubah background dashboard pribadi ke mode ${mode}.`
  );
  res.json({ dashboardBackground: config });
});

// Shared Authenticated Metadata
app.get('/api/meta', requireAuth, (req: Request, res: Response) => {
  const user = req.user!;
  const academicYears = db
    .prepare('SELECT id, name, is_active as isActive FROM academic_years ORDER BY id DESC')
    .all();
  const majors = db.prepare('SELECT id, code, name FROM majors ORDER BY name ASC').all();

  const classSql =
    user.role === 'bendahara_spp_1'
      ? 'SELECT c.id, c.name, c.grade_level as gradeLevel, c.major_id as majorId, m.code as majorCode, m.name as majorName, c.campus, c.academic_year_id as academicYearId FROM classes c JOIN majors m ON m.id = c.major_id WHERE c.campus = 1 ORDER BY c.name ASC'
      : user.role === 'bendahara_spp_2'
      ? 'SELECT c.id, c.name, c.grade_level as gradeLevel, c.major_id as majorId, m.code as majorCode, m.name as majorName, c.campus, c.academic_year_id as academicYearId FROM classes c JOIN majors m ON m.id = c.major_id WHERE c.campus = 2 ORDER BY c.name ASC'
      : 'SELECT c.id, c.name, c.grade_level as gradeLevel, c.major_id as majorId, m.code as majorCode, m.name as majorName, c.campus, c.academic_year_id as academicYearId FROM classes c JOIN majors m ON m.id = c.major_id ORDER BY c.campus ASC, c.name ASC';

  const classes = db.prepare(classSql).all();
  const schoolProfile = getSchoolProfile();

  res.json({
    academicYears,
    majors,
    classes,
    schoolProfile,
  });
});

// Dashboard Summary (Scoped to User Role / Campus)
app.get('/api/dashboard', requireAuth, (req: Request, res: Response) => {
  const user = req.user!;
  const defaultScope: ReportScope =
    user.role === 'super_admin' || user.effectivePermissions.includes('module_reports')
      ? 'terpadu'
      : user.role === 'bendahara_ppdb'
      ? 'ppdb'
      : user.role === 'bendahara_spp_1'
      ? 'spp_1'
      : user.role === 'bendahara_spp_2'
      ? 'spp_2'
      : 'pengembangan';
  const report = queryIntegratedReport({ scope: defaultScope }, user);

  let recentPaymentsSql = `
    SELECT 'PPDB' as category, p.receipt_no as receiptNo, p.amount, p.payment_date as paymentDate,
           p.payment_method as paymentMethod, s.full_name as studentName, s.campus, c.name as className
    FROM ppdb_payments p
    JOIN ppdb_orders o ON o.id = p.order_id
    JOIN students s ON s.id = o.student_id
    JOIN classes c ON c.id = s.class_id
  `;

  let billPaymentsSql = `
    SELECT CASE WHEN b.bill_type = 'spp' THEN 'SPP' ELSE 'Pengembangan' END as category,
           bp.receipt_no as receiptNo, bp.amount, bp.payment_date as paymentDate,
           bp.payment_method as paymentMethod, s.full_name as studentName, s.campus, c.name as className
    FROM bill_payments bp
    JOIN bills b ON b.id = bp.bill_id
    JOIN students s ON s.id = b.student_id
    JOIN classes c ON c.id = s.class_id
  `;

  if (user.role === 'bendahara_spp_1') {
    billPaymentsSql += " WHERE s.campus = 1 AND b.bill_type = 'spp'";
    recentPaymentsSql += ' WHERE 1=0';
  } else if (user.role === 'bendahara_spp_2') {
    billPaymentsSql += " WHERE s.campus = 2 AND b.bill_type = 'spp'";
    recentPaymentsSql += ' WHERE 1=0';
  } else if (user.role === 'bendahara_ppdb' && !user.effectivePermissions.includes('module_pengembangan')) {
    billPaymentsSql += ' WHERE 1=0';
  } else if (user.role === 'bendahara_pengembangan') {
    billPaymentsSql += " WHERE b.bill_type = 'pengembangan'";
    recentPaymentsSql += ' WHERE 1=0';
  }

  const recentPayments = db
    .prepare(
      `SELECT * FROM (
         ${recentPaymentsSql}
         UNION ALL
         ${billPaymentsSql}
       ) ORDER BY paymentDate DESC LIMIT 10`
    )
    .all();

  res.json({
    totals: report.totals,
    classRecap: report.classRecap,
    recentPayments,
  });
});

// ========================
// SUPER ADMIN: USERS & RBAC
// ========================
app.get('/api/admin/users', requireAuth, requirePermission('module_user_rbac'), (_req: Request, res: Response) => {
  const rows = db
    .prepare(
      `SELECT id, username, name, email, role, assigned_campus, nip_niy, is_active, created_at
       FROM users ORDER BY id ASC`
    )
    .all() as {
    id: number;
    username: string;
    name: string;
    email: string;
    role: UserRole;
    assigned_campus: number | null;
    nip_niy: string;
    is_active: number;
    created_at: string;
  }[];

  const perms = db
    .prepare('SELECT user_id, permission_key FROM user_permissions')
    .all() as { user_id: number; permission_key: PermissionKey }[];

  const permMap = new Map<number, PermissionKey[]>();
  for (const p of perms) {
    const arr = permMap.get(p.user_id) || [];
    arr.push(p.permission_key);
    permMap.set(p.user_id, arr);
  }

  const users = rows.map((r) => {
    const custom = permMap.get(r.id) || [];
    return {
      id: r.id,
      username: r.username,
      name: r.name,
      email: r.email,
      role: r.role,
      assignedCampus: r.assigned_campus === 1 || r.assigned_campus === 2 ? r.assigned_campus : null,
      nipNiy: r.nip_niy,
      signatureData: null,
      isActive: r.is_active === 1,
      customPermissions: custom,
      effectivePermissions: resolveEffectivePermissions(r.role, custom),
      createdAt: r.created_at,
    };
  });

  res.json({ users });
});

app.post('/api/admin/users', requireAuth, requirePermission('module_user_rbac'), (req: Request, res: Response) => {
  const { username, name, email, password, role, assignedCampus, nipNiy } = req.body || {};
  if (!username || !name || !email || !password || !role) {
    res.status(400).json({ error: 'Username, nama, email, password, dan role wajib diisi.' });
    return;
  }

  const validRoles: UserRole[] = [
    'super_admin',
    'bendahara_ppdb',
    'bendahara_spp_1',
    'bendahara_spp_2',
    'bendahara_pengembangan',
  ];
  if (!validRoles.includes(role)) {
    res.status(400).json({ error: 'Role tidak valid.' });
    return;
  }

  const campusVal =
    role === 'bendahara_spp_1'
      ? 1
      : role === 'bendahara_spp_2'
      ? 2
      : assignedCampus === 1 || assignedCampus === 2
      ? assignedCampus
      : null;

  try {
    const result = db
      .prepare(
        `INSERT INTO users (username, name, email, password_hash, role, assigned_campus, nip_niy)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        String(username).trim(),
        String(name).trim(),
        String(email).trim(),
        hashPassword(String(password)),
        role,
        campusVal,
        String(nipNiy || '-').trim()
      );

    logActivity(req.user!, 'CREATE_USER', 'Admin RBAC', `Menambahkan akun ${username} (${role}).`);
    res.status(201).json({ id: result.lastInsertRowid });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('UNIQUE')) {
      res.status(409).json({ error: 'Username atau email sudah digunakan.' });
      return;
    }
    res.status(500).json({ error: 'Gagal menyimpan akun pengguna.' });
  }
});

app.put('/api/admin/users/:id', requireAuth, requirePermission('module_user_rbac'), (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'ID user tidak valid.' });
    return;
  }

  const existing = db
    .prepare('SELECT id, username, name, email, role, assigned_campus, nip_niy, is_active FROM users WHERE id = ?')
    .get(id) as
    | {
        id: number;
        username: string;
        name: string;
        email: string;
        role: UserRole;
        assigned_campus: number | null;
        nip_niy: string;
        is_active: number;
      }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'User tidak ditemukan.' });
    return;
  }

  const { username, name, email, role, assignedCampus, nipNiy, isActive, password } = req.body || {};
  const nextUsername = username !== undefined ? String(username).trim() : existing.username;
  const nextName = name !== undefined ? String(name).trim() : existing.name;
  const nextEmail = email !== undefined ? String(email).trim() : existing.email;
  const nextRole = (role !== undefined ? role : existing.role) as UserRole;

  if (!nextUsername || nextUsername.length < 3 || !nextName || !nextEmail) {
    res.status(400).json({ error: 'Username (min. 3 karakter), nama, dan email wajib diisi.' });
    return;
  }

  const validRoles: UserRole[] = [
    'super_admin',
    'bendahara_ppdb',
    'bendahara_spp_1',
    'bendahara_spp_2',
    'bendahara_pengembangan',
  ];
  if (!validRoles.includes(nextRole)) {
    res.status(400).json({ error: 'Role tidak valid.' });
    return;
  }

  if (password !== undefined && String(password).length > 0 && String(password).length < 6) {
    res.status(400).json({ error: 'Kata sandi baru minimal 6 karakter.' });
    return;
  }

  const campusVal =
    nextRole === 'bendahara_spp_1'
      ? 1
      : nextRole === 'bendahara_spp_2'
      ? 2
      : assignedCampus === 1 || assignedCampus === 2
      ? assignedCampus
      : null;

  try {
    db.prepare(
      `UPDATE users SET username = ?, name = ?, email = ?, role = ?, assigned_campus = ?, nip_niy = ?, is_active = ?
       WHERE id = ?`
    ).run(
      nextUsername,
      nextName,
      nextEmail,
      nextRole,
      campusVal,
      String(nipNiy !== undefined ? nipNiy : existing.nip_niy || '-').trim() || '-',
      isActive === false ? 0 : 1,
      id
    );

    if (password && String(password).length >= 6) {
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(
        hashPassword(String(password)),
        id
      );
    }

    logActivity(
      req.user!,
      'UPDATE_USER',
      'Admin RBAC',
      `Memperbarui akun @${nextUsername} (${nextName}).`
    );
    res.json({ ok: true, user: loadUserById(id) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('UNIQUE')) {
      res.status(409).json({ error: 'Username atau email sudah digunakan akun lain.' });
      return;
    }
    res.status(500).json({ error: 'Gagal memperbarui akun pengguna.' });
  }
});

app.put('/api/admin/users/:id/reset-password', requireAuth, requirePermission('module_user_rbac'), (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'ID user tidak valid.' });
    return;
  }

  const newPassword = String(req.body?.newPassword || '');
  if (newPassword.length < 6) {
    res.status(400).json({ error: 'Kata sandi baru minimal 6 karakter.' });
    return;
  }

  const existing = db
    .prepare('SELECT id, username, name FROM users WHERE id = ?')
    .get(id) as { id: number; username: string; name: string } | undefined;
  if (!existing) {
    res.status(404).json({ error: 'User tidak ditemukan.' });
    return;
  }

  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(
    hashPassword(newPassword),
    id
  );

  logActivity(
    req.user!,
    'RESET_PASSWORD',
    'Admin RBAC',
    `Mereset kata sandi akun @${existing.username} (${existing.name}).`
  );
  res.json({ ok: true });
});

app.put('/api/admin/users/:id/permissions', requireAuth, requirePermission('module_user_rbac'), (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'ID user tidak valid.' });
    return;
  }

  const permissions = Array.isArray(req.body?.permissions)
    ? (req.body.permissions as PermissionKey[])
    : [];

  const validPerms = new Set<PermissionKey>([
    'module_ppdb',
    'module_spp_campus_1',
    'module_spp_campus_2',
    'module_pengembangan',
    'module_import',
    'module_reports',
    'module_master_data',
    'module_user_rbac',
  ]);

  const cleanPerms = permissions.filter((p) => validPerms.has(p));

  const tx = db.transaction(() => {
    db.prepare('DELETE FROM user_permissions WHERE user_id = ?').run(id);
    const ins = db.prepare(
      'INSERT INTO user_permissions (user_id, permission_key, granted_by) VALUES (?, ?, ?)'
    );
    for (const p of cleanPerms) {
      ins.run(id, p, req.user!.id);
    }
  });
  tx();

  logActivity(
    req.user!,
    'UPDATE_PERMISSIONS',
    'Admin RBAC',
    `Mengubah delegasi hak akses dinamis untuk user ID ${id}: ${cleanPerms.join(', ') || 'Default Role'}.`
  );

  res.json({ ok: true, user: loadUserById(id) });
});

app.delete('/api/admin/users/:id', requireAuth, requirePermission('module_user_rbac'), (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'ID user tidak valid.' });
    return;
  }
  if (id === req.user!.id) {
    res.status(400).json({ error: 'Tidak dapat menghapus akun yang sedang aktif digunakan.' });
    return;
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  logActivity(req.user!, 'DELETE_USER', 'Admin RBAC', `Menghapus akun ID ${id}.`);
  res.json({ ok: true });
});

// ========================
// SUPER ADMIN: SCHOOL PROFILE & MASTER DATA
// ========================
app.get('/api/admin/school-profile', requireAuth, (_req: Request, res: Response) => {
  res.json({ profile: getSchoolProfile() });
});

app.put('/api/admin/school-profile', requireAuth, requirePermission('module_master_data'), (req: Request, res: Response) => {
  const p = req.body || {};
  const existing = getSchoolProfile();

  const resolveNullableImage = (incoming: unknown, current: string | null): string | null => {
    if (incoming === null) return null;
    if (typeof incoming === 'string') {
      const trimmed = incoming.trim();
      return trimmed ? trimmed : null;
    }
    return current;
  };

  const nextLogo = resolveNullableImage(p.logoData, existing.logoData);
  const nextHmSig = resolveNullableImage(p.headmasterSignatureData, existing.headmasterSignatureData);
  const nextTrSig = resolveNullableImage(p.treasurerSignatureData, existing.treasurerSignatureData);
  const nextStamp = resolveNullableImage(p.stampData, existing.stampData);
  const nextLayout =
    p.signatureLayout !== undefined
      ? normalizeSignatureLayout(p.signatureLayout)
      : normalizeSignatureLayout(existing.signatureLayout);

  db.prepare(`
    UPDATE school_profile SET
      school_name = ?, foundation_name = ?, npsn = ?, address = ?, phone = ?,
      email = ?, website = ?, city = ?, headmaster_name = ?, headmaster_nip = ?,
      main_treasurer_name = ?, main_treasurer_nip = ?,
      logo_data = ?,
      headmaster_signature_data = ?,
      treasurer_signature_data = ?,
      stamp_data = ?,
      signature_layout = ?,
      updated_at = datetime('now')
    WHERE id = 1
  `).run(
    String(p.schoolName ?? existing.schoolName).trim(),
    String(p.foundationName ?? existing.foundationName).trim(),
    String(p.npsn ?? existing.npsn).trim(),
    String(p.address ?? existing.address).trim(),
    String(p.phone ?? existing.phone).trim(),
    String(p.email ?? existing.email).trim(),
    String(p.website ?? existing.website).trim(),
    String(p.city ?? existing.city).trim(),
    String(p.headmasterName ?? existing.headmasterName).trim(),
    String(p.headmasterNip ?? existing.headmasterNip).trim(),
    String(p.mainTreasurerName ?? existing.mainTreasurerName).trim(),
    String(p.mainTreasurerNip ?? existing.mainTreasurerNip).trim(),
    nextLogo,
    nextHmSig,
    nextTrSig,
    nextStamp,
    JSON.stringify(nextLayout)
  );

  logActivity(req.user!, 'UPDATE_SCHOOL_PROFILE', 'Master Data', 'Memperbarui profil sekolah, kop surat, gambar TTD/stempel, dan tata letak tanda tangan.');
  res.json({ profile: getSchoolProfile() });
});

app.get('/api/admin/students', requireAuth, (req: Request, res: Response) => {
  const user = req.user!;
  const campusFilter = parsePositiveInt(req.query.campus);
  const classFilter = parsePositiveInt(req.query.classId);
  const search = String(req.query.q || '').trim().toLowerCase();

  const where: string[] = ['1=1'];
  const params: unknown[] = [];

  if (user.role === 'bendahara_spp_1') {
    where.push('s.campus = 1');
  } else if (user.role === 'bendahara_spp_2') {
    where.push('s.campus = 2');
  } else if (campusFilter === 1 || campusFilter === 2) {
    where.push('s.campus = ?');
    params.push(campusFilter);
  }

  if (classFilter) {
    where.push('s.class_id = ?');
    params.push(classFilter);
  }
  if (search) {
    where.push('(LOWER(s.full_name) LIKE ? OR s.nisn LIKE ? OR s.nis LIKE ?)');
    params.push(`%${search}%`, `%${search}%`, `%${search}%`);
  }

  const students = db
    .prepare(
      `SELECT s.id, s.nisn, s.nis, s.full_name as fullName, s.gender, s.campus,
              s.class_id as classId, c.name as className, c.grade_level as gradeLevel,
              s.major_id as majorId, m.code as majorCode, m.name as majorName,
              s.academic_year_id as academicYearId, ay.name as academicYearName,
              s.parent_name as parentName, s.parent_phone as parentPhone,
              s.is_ppdb_new as isPpdbNew, s.status, s.created_at as createdAt
       FROM students s
       JOIN classes c ON c.id = s.class_id
       JOIN majors m ON m.id = s.major_id
       JOIN academic_years ay ON ay.id = s.academic_year_id
       WHERE ${where.join(' AND ')}
       ORDER BY s.campus ASC, c.name ASC, s.full_name ASC`
    )
    .all(...params);

  res.json({ students });
});

app.get('/api/admin/students/export', requireAuth, requirePermission('module_master_data'), (_req: Request, res: Response) => {
  const buf = exportStudentsBuffer();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="Data_Siswa_${new Date().toISOString().slice(0, 10)}.xlsx"`
  );
  res.send(buf);
});

app.post('/api/admin/students', requireAuth, requirePermission('module_master_data'), (req: Request, res: Response) => {
  const b = req.body || {};
  if (!b.nisn || !b.fullName || !b.classId || !b.majorId || !b.academicYearId) {
    res.status(400).json({ error: 'Data siswa wajib dilengkapi (NISN, Nama, Kelas, Jurusan, Tahun Ajaran).' });
    return;
  }

  const cls = db.prepare('SELECT campus FROM classes WHERE id = ?').get(Number(b.classId)) as
    | { campus: CampusNumber }
    | undefined;
  const campus = b.campus === 1 || b.campus === 2 ? b.campus : cls?.campus || 1;

  try {
    const result = db
      .prepare(
        `INSERT INTO students (
          nisn, nis, full_name, gender, campus, class_id, major_id, academic_year_id,
          parent_name, parent_phone, is_ppdb_new, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'aktif')`
      )
      .run(
        String(b.nisn).trim(),
        String(b.nis || String(b.nisn).slice(-6)).trim(),
        String(b.fullName).trim(),
        b.gender === 'P' ? 'P' : 'L',
        campus,
        Number(b.classId),
        Number(b.majorId),
        Number(b.academicYearId),
        String(b.parentName || '-').trim(),
        String(b.parentPhone || '-').trim(),
        b.isPpdbNew ? 1 : 0
      );
    logActivity(req.user!, 'CREATE_STUDENT', 'Master Data', `Menambahkan siswa ${b.fullName} (NISN: ${b.nisn}).`);
    res.status(201).json({ id: result.lastInsertRowid });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('UNIQUE')) {
      res.status(409).json({ error: 'NISN sudah terdaftar.' });
      return;
    }
    res.status(500).json({ error: 'Gagal menambahkan data siswa.' });
  }
});

app.put('/api/admin/students/:id', requireAuth, requirePermission('module_master_data'), (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'ID siswa tidak valid.' });
    return;
  }
  const existing = db
    .prepare('SELECT id, class_id, major_id, academic_year_id, campus FROM students WHERE id = ?')
    .get(id) as
    | { id: number; class_id: number; major_id: number; academic_year_id: number; campus: CampusNumber }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Data siswa tidak ditemukan.' });
    return;
  }

  const b = req.body || {};
  const nisn = String(b.nisn || '').trim();
  const fullName = String(b.fullName || '').trim();
  const classId = parsePositiveInt(b.classId) || existing.class_id;
  if (!nisn || !fullName) {
    res.status(400).json({ error: 'NISN dan Nama Lengkap siswa wajib diisi.' });
    return;
  }

  const cls = db
    .prepare('SELECT id, major_id, campus, academic_year_id FROM classes WHERE id = ?')
    .get(classId) as
    | { id: number; major_id: number; campus: CampusNumber; academic_year_id: number }
    | undefined;
  if (!cls) {
    res.status(400).json({ error: 'Kelas yang dipilih tidak ditemukan.' });
    return;
  }

  const majorId = parsePositiveInt(b.majorId) || cls.major_id || existing.major_id;
  const academicYearId = parsePositiveInt(b.academicYearId) || cls.academic_year_id || existing.academic_year_id;
  const campus: CampusNumber = b.campus === 1 || b.campus === 2 ? b.campus : cls.campus;
  const statusVal =
    b.status === 'lulus' || b.status === 'pindah' || b.status === 'aktif' ? b.status : 'aktif';

  try {
    db.prepare(
      `UPDATE students SET nisn = ?, nis = ?, full_name = ?, gender = ?, campus = ?,
       class_id = ?, major_id = ?, academic_year_id = ?, parent_name = ?, parent_phone = ?,
       is_ppdb_new = ?, status = ? WHERE id = ?`
    ).run(
      nisn,
      String(b.nis || nisn.slice(-6)).trim(),
      fullName,
      b.gender === 'P' ? 'P' : 'L',
      campus,
      classId,
      majorId,
      academicYearId,
      String(b.parentName || '-').trim(),
      String(b.parentPhone || '-').trim(),
      b.isPpdbNew ? 1 : 0,
      statusVal,
      id
    );
    logActivity(req.user!, 'UPDATE_STUDENT', 'Master Data', `Memperbarui siswa ${fullName} (NISN: ${nisn}).`);
    res.json({ ok: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('UNIQUE')) {
      res.status(409).json({ error: 'NISN sudah digunakan siswa lain.' });
      return;
    }
    res.status(500).json({ error: 'Gagal memperbarui data siswa.' });
  }
});

app.delete('/api/admin/students/:id', requireAuth, requirePermission('module_master_data'), (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'ID siswa tidak valid.' });
    return;
  }
  db.prepare('DELETE FROM students WHERE id = ?').run(id);
  logActivity(req.user!, 'DELETE_STUDENT', 'Master Data', `Menghapus siswa ID ${id}.`);
  res.json({ ok: true });
});

app.post('/api/admin/majors', requireAuth, requirePermission('module_master_data'), (req: Request, res: Response) => {
  const code = String(req.body?.code || '').trim().toUpperCase();
  const name = String(req.body?.name || '').trim();
  if (!code || !name) {
    res.status(400).json({ error: 'Kode dan nama jurusan wajib diisi.' });
    return;
  }
  try {
    const r = db.prepare('INSERT INTO majors (code, name) VALUES (?, ?)').run(code, name);
    logActivity(req.user!, 'CREATE_MAJOR', 'Master Data', `Menambahkan jurusan ${code} - ${name}.`);
    res.status(201).json({ id: r.lastInsertRowid });
  } catch {
    res.status(409).json({ error: 'Kode jurusan sudah ada.' });
  }
});

app.put('/api/admin/majors/:id', requireAuth, requirePermission('module_master_data'), (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'ID jurusan tidak valid.' });
    return;
  }
  const code = String(req.body?.code || '').trim().toUpperCase();
  const name = String(req.body?.name || '').trim();
  if (!code || !name) {
    res.status(400).json({ error: 'Kode dan nama jurusan wajib diisi.' });
    return;
  }
  const existing = db.prepare('SELECT id FROM majors WHERE id = ?').get(id);
  if (!existing) {
    res.status(404).json({ error: 'Jurusan tidak ditemukan.' });
    return;
  }
  try {
    db.prepare('UPDATE majors SET code = ?, name = ? WHERE id = ?').run(code, name, id);
    logActivity(req.user!, 'UPDATE_MAJOR', 'Master Data', `Memperbarui jurusan ID ${id}: ${code} - ${name}.`);
    res.json({ ok: true });
  } catch {
    res.status(409).json({ error: 'Kode jurusan sudah digunakan jurusan lain.' });
  }
});

app.delete('/api/admin/majors/:id', requireAuth, requirePermission('module_master_data'), (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'ID jurusan tidak valid.' });
    return;
  }
  const classRef = (db.prepare('SELECT COUNT(*) as c FROM classes WHERE major_id = ?').get(id) as { c: number }).c;
  const studentRef = (db.prepare('SELECT COUNT(*) as c FROM students WHERE major_id = ?').get(id) as { c: number }).c;
  if (classRef > 0 || studentRef > 0) {
    res.status(409).json({
      error: `Jurusan tidak dapat dihapus karena masih digunakan oleh ${classRef} kelas dan ${studentRef} siswa.`,
    });
    return;
  }
  db.prepare('DELETE FROM majors WHERE id = ?').run(id);
  logActivity(req.user!, 'DELETE_MAJOR', 'Master Data', `Menghapus jurusan ID ${id}.`);
  res.json({ ok: true });
});

app.post('/api/admin/classes', requireAuth, requirePermission('module_master_data'), (req: Request, res: Response) => {
  const { name, gradeLevel, majorId, campus, academicYearId } = req.body || {};
  if (!name || !gradeLevel || !majorId || !academicYearId) {
    res.status(400).json({ error: 'Nama kelas, tingkat, jurusan, dan tahun ajaran wajib diisi.' });
    return;
  }
  try {
    const r = db
      .prepare(
        'INSERT INTO classes (name, grade_level, major_id, campus, academic_year_id) VALUES (?, ?, ?, ?, ?)'
      )
      .run(
        String(name).trim(),
        String(gradeLevel).trim(),
        Number(majorId),
        campus === 2 ? 2 : 1,
        Number(academicYearId)
      );
    logActivity(req.user!, 'CREATE_CLASS', 'Master Data', `Menambahkan kelas ${name} (Kampus ${campus === 2 ? 2 : 1}).`);
    res.status(201).json({ id: r.lastInsertRowid });
  } catch {
    res.status(409).json({ error: 'Kelas tersebut sudah terdaftar pada tahun ajaran ini.' });
  }
});

app.put('/api/admin/classes/:id', requireAuth, requirePermission('module_master_data'), (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'ID kelas tidak valid.' });
    return;
  }
  const existing = db
    .prepare('SELECT id, academic_year_id FROM classes WHERE id = ?')
    .get(id) as { id: number; academic_year_id: number } | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Kelas tidak ditemukan.' });
    return;
  }

  const name = String(req.body?.name || '').trim();
  const gradeLevel = String(req.body?.gradeLevel || name.split(' ')[0] || '').trim();
  const majorId = parsePositiveInt(req.body?.majorId);
  const campusVal = req.body?.campus === 2 ? 2 : 1;
  const academicYearId = parsePositiveInt(req.body?.academicYearId) || existing.academic_year_id;

  if (!name || !gradeLevel || !majorId) {
    res.status(400).json({ error: 'Nama kelas, tingkat, dan jurusan wajib diisi.' });
    return;
  }

  try {
    db.transaction(() => {
      db.prepare(
        `UPDATE classes SET name = ?, grade_level = ?, major_id = ?, campus = ?, academic_year_id = ?
         WHERE id = ?`
      ).run(name, gradeLevel, majorId, campusVal, academicYearId, id);

      db.prepare('UPDATE students SET campus = ?, major_id = ? WHERE class_id = ?').run(
        campusVal,
        majorId,
        id
      );
    })();

    logActivity(
      req.user!,
      'UPDATE_CLASS',
      'Master Data',
      `Memperbarui kelas ID ${id}: ${name} (Kampus ${campusVal}).`
    );
    res.json({ ok: true });
  } catch {
    res.status(409).json({ error: 'Nama kelas tersebut sudah terdaftar pada tahun ajaran ini.' });
  }
});

app.delete('/api/admin/classes/:id', requireAuth, requirePermission('module_master_data'), (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'ID kelas tidak valid.' });
    return;
  }
  const existing = db.prepare('SELECT id, name FROM classes WHERE id = ?').get(id) as
    | { id: number; name: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Kelas tidak ditemukan.' });
    return;
  }

  const studentCount = (
    db.prepare('SELECT COUNT(*) as c FROM students WHERE class_id = ?').get(id) as { c: number }
  ).c;
  if (studentCount > 0) {
    res.status(409).json({
      error: `Kelas ${existing.name} tidak dapat dihapus karena masih memiliki ${studentCount} siswa terdaftar. Pindahkan atau hapus siswa di kelas ini terlebih dahulu.`,
    });
    return;
  }

  db.prepare('DELETE FROM classes WHERE id = ?').run(id);
  logActivity(req.user!, 'DELETE_CLASS', 'Master Data', `Menghapus kelas ${existing.name} (ID ${id}).`);
  res.json({ ok: true });
});

app.post('/api/admin/academic-years', requireAuth, requirePermission('module_master_data'), (req: Request, res: Response) => {
  const name = String(req.body?.name || '').trim();
  const isActive = Boolean(req.body?.isActive);
  if (!name) {
    res.status(400).json({ error: 'Nama tahun ajaran wajib diisi (misal 2027/2028).' });
    return;
  }
  const tx = db.transaction(() => {
    if (isActive) {
      db.prepare('UPDATE academic_years SET is_active = 0').run();
    }
    return db
      .prepare('INSERT INTO academic_years (name, is_active) VALUES (?, ?)')
      .run(name, isActive ? 1 : 0).lastInsertRowid;
  });
  try {
    const id = tx();
    logActivity(req.user!, 'CREATE_ACADEMIC_YEAR', 'Master Data', `Menambahkan tahun ajaran ${name}.`);
    res.status(201).json({ id });
  } catch {
    res.status(409).json({ error: 'Tahun ajaran sudah terdaftar.' });
  }
});

app.put('/api/admin/academic-years/:id/activate', requireAuth, requirePermission('module_master_data'), (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'ID tidak valid.' });
    return;
  }
  db.transaction(() => {
    db.prepare('UPDATE academic_years SET is_active = 0').run();
    db.prepare('UPDATE academic_years SET is_active = 1 WHERE id = ?').run(id);
  })();
  res.json({ ok: true });
});

app.get('/api/admin/logs', requireAuth, requirePermission('module_user_rbac'), (_req: Request, res: Response) => {
  const logs = db
    .prepare(
      `SELECT id, user_id as userId, user_name as userName, role, action, module, details, created_at as createdAt
       FROM activity_logs ORDER BY id DESC LIMIT 100`
    )
    .all();
  res.json({ logs });
});

app.get('/api/admin/schema', requireAuth, requirePermission('module_user_rbac'), (_req: Request, res: Response) => {
  res.json({ sql: SCHEMA_SQL });
});

// ========================
// SUPER ADMIN ONLY: KELOLA & HAPUS TAGIHAN SISWA
// ========================
app.get('/api/admin/bills', requireAuth, requireSuperAdmin, (req: Request, res: Response) => {
  const billType = String(req.query.billType || '').trim();
  const campus = parsePositiveInt(req.query.campus);
  const status = String(req.query.status || '').trim();
  const q = String(req.query.q || '').trim().toLowerCase();

  const billWhere: string[] = ['1=1'];
  const billParams: unknown[] = [];

  if (billType === 'spp' || billType === 'pengembangan') {
    billWhere.push('b.bill_type = ?');
    billParams.push(billType);
  }
  if (campus === 1 || campus === 2) {
    billWhere.push('s.campus = ?');
    billParams.push(campus);
  }
  if (status) {
    billWhere.push('b.status = ?');
    billParams.push(status);
  }
  if (q) {
    billWhere.push('(LOWER(s.full_name) LIKE ? OR s.nisn LIKE ? OR LOWER(b.title) LIKE ?)');
    billParams.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }

  const billRows = db
    .prepare(
      `SELECT b.id, b.student_id as studentId, s.nisn as studentNisn, s.full_name as studentName,
              s.campus, s.class_id as classId, c.name as className, m.name as majorName,
              b.bill_type as billType, b.title, b.billing_month as billingMonth,
              b.billing_year as billingYear, b.amount, b.paid_amount as paidAmount,
              b.status, b.due_date as dueDate, b.created_at as createdAt
       FROM bills b
       JOIN students s ON s.id = b.student_id
       JOIN classes c ON c.id = s.class_id
       JOIN majors m ON m.id = s.major_id
       WHERE ${billWhere.join(' AND ')}
       ORDER BY b.id DESC`
    )
    .all(...billParams) as Record<string, unknown>[];

  const bills = billRows.map((r) => ({
    ...r,
    remainingAmount: Math.max(0, Number(r.amount) - Number(r.paidAmount)),
  }));

  const ppdbWhere: string[] = ['1=1'];
  const ppdbParams: unknown[] = [];
  if (campus === 1 || campus === 2) {
    ppdbWhere.push('s.campus = ?');
    ppdbParams.push(campus);
  }
  if (status) {
    ppdbWhere.push('o.status = ?');
    ppdbParams.push(status);
  }
  if (q) {
    ppdbWhere.push('(LOWER(s.full_name) LIKE ? OR s.nisn LIKE ? OR LOWER(o.scholarship_name) LIKE ?)');
    ppdbParams.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }

  const ppdbRows = db
    .prepare(
      `SELECT o.id, o.student_id as studentId, s.nisn as studentNisn, s.full_name as studentName,
              s.campus, c.name as className, m.name as majorName,
              o.academic_year_id as academicYearId, o.total_uniform_amount as totalUniformAmount,
              o.scholarship_name as scholarshipName, o.scholarship_amount as scholarshipAmount,
              o.net_bill_amount as netBillAmount, o.paid_amount as paidAmount,
              o.status, o.notes, o.updated_at as updatedAt
       FROM ppdb_orders o
       JOIN students s ON s.id = o.student_id
       JOIN classes c ON c.id = s.class_id
       JOIN majors m ON m.id = s.major_id
       WHERE ${ppdbWhere.join(' AND ')}
       ORDER BY o.id DESC`
    )
    .all(...ppdbParams) as Record<string, unknown>[];

  const ppdbOrders = ppdbRows.map((o) => ({
    ...o,
    remainingAmount: Math.max(0, Number(o.netBillAmount) - Number(o.paidAmount)),
  }));

  res.json({ bills, ppdbOrders });
});

app.put('/api/admin/bills/:id', requireAuth, requireSuperAdmin, (req: Request, res: Response) => {
  const billId = parsePositiveInt(req.params.id);
  if (!billId) {
    res.status(400).json({ error: 'ID tagihan tidak valid.' });
    return;
  }

  const existing = db
    .prepare(
      `SELECT b.id, b.title, b.amount, b.paid_amount, b.bill_type, b.billing_month, b.billing_year, b.due_date,
              s.full_name
       FROM bills b
       JOIN students s ON s.id = b.student_id
       WHERE b.id = ?`
    )
    .get(billId) as
    | {
        id: number;
        title: string;
        amount: number;
        paid_amount: number;
        bill_type: 'spp' | 'pengembangan';
        billing_month: number | null;
        billing_year: number;
        due_date: string;
        full_name: string;
      }
    | undefined;

  if (!existing) {
    res.status(404).json({ error: 'Tagihan siswa tidak ditemukan.' });
    return;
  }

  const b = req.body || {};
  const title = String(b.title ?? existing.title).trim();
  const amount = Math.round(Number(b.amount ?? existing.amount));
  const billType: 'spp' | 'pengembangan' =
    b.billType === 'spp' || b.billType === 'pengembangan' ? b.billType : existing.bill_type;
  const billingYear = parsePositiveInt(b.billingYear) || existing.billing_year;
  const billingMonth =
    billType === 'spp'
      ? parsePositiveInt(b.billingMonth) || existing.billing_month || 1
      : b.billingMonth === null || b.billingMonth === ''
      ? null
      : parsePositiveInt(b.billingMonth);
  const dueDate = String(b.dueDate ?? existing.due_date).trim() || existing.due_date;

  if (!title) {
    res.status(400).json({ error: 'Judul tagihan wajib diisi.' });
    return;
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    res.status(400).json({ error: 'Nominal tagihan harus lebih dari 0.' });
    return;
  }
  if (amount < existing.paid_amount) {
    res.status(400).json({
      error: `Nominal tagihan tidak boleh lebih kecil dari jumlah yang sudah dibayar (Rp ${existing.paid_amount}).`,
    });
    return;
  }

  const nextStatus = computePaymentStatus(amount, existing.paid_amount);

  db.prepare(
    `UPDATE bills
     SET bill_type = ?, title = ?, amount = ?, billing_month = ?, billing_year = ?, due_date = ?, status = ?
     WHERE id = ?`
  ).run(billType, title, amount, billingMonth, billingYear, dueDate, nextStatus, billId);

  logActivity(
    req.user!,
    'ADMIN_UPDATE_BILL',
    'Admin Tagihan',
    `Memperbarui tagihan ${existing.full_name}: "${title}" (Rp ${amount}).`
  );

  res.json({ ok: true, status: nextStatus });
});

app.delete('/api/admin/bills/:id', requireAuth, requireSuperAdmin, (req: Request, res: Response) => {
  const billId = parsePositiveInt(req.params.id);
  if (!billId) {
    res.status(400).json({ error: 'ID tagihan tidak valid.' });
    return;
  }

  const existing = db
    .prepare(
      `SELECT b.id, b.title, b.amount, b.bill_type, s.full_name
       FROM bills b
       JOIN students s ON s.id = b.student_id
       WHERE b.id = ?`
    )
    .get(billId) as
    | { id: number; title: string; amount: number; bill_type: string; full_name: string }
    | undefined;

  if (!existing) {
    res.status(404).json({ error: 'Tagihan siswa tidak ditemukan.' });
    return;
  }

  db.prepare('DELETE FROM bills WHERE id = ?').run(billId);
  logActivity(
    req.user!,
    'ADMIN_DELETE_BILL',
    'Admin Tagihan',
    `Menghapus tagihan ${existing.bill_type.toUpperCase()} "${existing.title}" milik ${existing.full_name} (Rp ${existing.amount}).`
  );
  res.json({ ok: true });
});

app.put('/api/admin/ppdb-orders/:id', requireAuth, requireSuperAdmin, (req: Request, res: Response) => {
  const orderId = parsePositiveInt(req.params.id);
  if (!orderId) {
    res.status(400).json({ error: 'ID tagihan PPDB tidak valid.' });
    return;
  }

  const existing = db
    .prepare(
      `SELECT o.id, o.total_uniform_amount, o.paid_amount, o.scholarship_name, o.scholarship_amount, o.notes,
              s.full_name
       FROM ppdb_orders o
       JOIN students s ON s.id = o.student_id
       WHERE o.id = ?`
    )
    .get(orderId) as
    | {
        id: number;
        total_uniform_amount: number;
        paid_amount: number;
        scholarship_name: string;
        scholarship_amount: number;
        notes: string;
        full_name: string;
      }
    | undefined;

  if (!existing) {
    res.status(404).json({ error: 'Tagihan PPDB tidak ditemukan.' });
    return;
  }

  const scholarshipName = String(req.body?.scholarshipName ?? existing.scholarship_name).trim();
  const rawScholarship = Math.max(0, Math.round(Number(req.body?.scholarshipAmount ?? existing.scholarship_amount)));
  const notes = String(req.body?.notes ?? existing.notes).trim();

  const appliedScholarship = Math.min(existing.total_uniform_amount, rawScholarship);
  const netBillAmount = Math.max(0, existing.total_uniform_amount - appliedScholarship);

  if (netBillAmount < existing.paid_amount) {
    res.status(400).json({
      error: `Tagihan netto setelah beasiswa (Rp ${netBillAmount}) tidak boleh kurang dari nominal terbayar (Rp ${existing.paid_amount}).`,
    });
    return;
  }

  const status = computePaymentStatus(netBillAmount, existing.paid_amount);

  db.prepare(
    `UPDATE ppdb_orders
     SET scholarship_name = ?, scholarship_amount = ?, net_bill_amount = ?, status = ?, notes = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).run(scholarshipName, appliedScholarship, netBillAmount, status, notes, orderId);

  logActivity(
    req.user!,
    'ADMIN_UPDATE_PPDB_ORDER',
    'Admin Tagihan',
    `Memperbarui tagihan PPDB ${existing.full_name} (netto Rp ${netBillAmount}).`
  );

  res.json({ ok: true, status });
});

app.delete('/api/admin/ppdb-orders/:id', requireAuth, requireSuperAdmin, (req: Request, res: Response) => {
  const orderId = parsePositiveInt(req.params.id);
  if (!orderId) {
    res.status(400).json({ error: 'ID tagihan PPDB tidak valid.' });
    return;
  }

  const existing = db
    .prepare(
      `SELECT o.id, o.net_bill_amount, s.full_name
       FROM ppdb_orders o
       JOIN students s ON s.id = o.student_id
       WHERE o.id = ?`
    )
    .get(orderId) as { id: number; net_bill_amount: number; full_name: string } | undefined;

  if (!existing) {
    res.status(404).json({ error: 'Tagihan PPDB tidak ditemukan.' });
    return;
  }

  db.prepare('DELETE FROM ppdb_orders WHERE id = ?').run(orderId);
  logActivity(
    req.user!,
    'ADMIN_DELETE_PPDB_ORDER',
    'Admin Tagihan',
    `Menghapus tagihan seragam PPDB milik ${existing.full_name} (Rp ${existing.net_bill_amount}).`
  );
  res.json({ ok: true });
});

// ========================
// MODUL 1: PPDB & SERAGAM (Bendahara 1 + Super Admin)
// ========================
app.get('/api/ppdb/uniforms', requireAuth, requirePermission('module_ppdb'), (_req: Request, res: Response) => {
  const rows = db
    .prepare('SELECT id, name, unit_price, available_sizes, is_active FROM uniform_items ORDER BY id ASC')
    .all() as { id: number; name: string; unit_price: number; available_sizes: string; is_active: number }[];
  const uniforms = rows.map((r) => ({
    id: r.id,
    name: r.name,
    unitPrice: r.unit_price,
    availableSizes: JSON.parse(r.available_sizes || '["S","M","L","XL"]'),
    isActive: r.is_active === 1,
  }));
  res.json({ uniforms });
});

app.get('/api/ppdb/uniforms/template', requireAuth, requirePermission('module_ppdb'), (_req: Request, res: Response) => {
  const buf = buildUniformCatalogTemplateBuffer();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="Template_Katalog_Seragam.xlsx"');
  res.send(buf);
});

app.get('/api/ppdb/uniforms/export', requireAuth, requirePermission('module_ppdb'), (_req: Request, res: Response) => {
  const buf = exportUniformCatalogBuffer();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="Katalog_Seragam_${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.send(buf);
});

app.post(
  '/api/ppdb/uniforms/import',
  requireAuth,
  requirePermission('module_ppdb'),
  upload.single('file'),
  (req: Request, res: Response) => {
    if (!req.file) {
      res.status(400).json({ error: 'Silakan pilih file Excel (.xlsx) untuk diunggah.' });
      return;
    }
    const result = importUniformCatalogFromBuffer(req.file.buffer, req.user!);
    res.status(result.ok ? 200 : 422).json(result);
  }
);

app.post('/api/ppdb/uniforms', requireAuth, requirePermission('module_ppdb'), (req: Request, res: Response) => {
  const name = String(req.body?.name || '').trim();
  const unitPrice = Math.max(0, Math.round(Number(req.body?.unitPrice) || 0));
  const sizes = Array.isArray(req.body?.availableSizes)
    ? req.body.availableSizes
    : ['S', 'M', 'L', 'XL', 'XXL'];
  if (!name || unitPrice <= 0) {
    res.status(400).json({ error: 'Nama item seragam dan harga satuan valid wajib diisi.' });
    return;
  }
  try {
    const r = db
      .prepare('INSERT INTO uniform_items (name, unit_price, available_sizes) VALUES (?, ?, ?)')
      .run(name, unitPrice, JSON.stringify(sizes));
    logActivity(req.user!, 'CREATE_UNIFORM', 'PPDB', `Menambahkan item seragam ${name}.`);
    res.status(201).json({ id: r.lastInsertRowid });
  } catch {
    res.status(409).json({ error: 'Nama seragam sudah ada.' });
  }
});

app.put('/api/ppdb/uniforms/:id', requireAuth, requirePermission('module_ppdb'), (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'ID seragam tidak valid.' });
    return;
  }
  const existing = db
    .prepare('SELECT id, available_sizes FROM uniform_items WHERE id = ?')
    .get(id) as { id: number; available_sizes: string } | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Item seragam tidak ditemukan.' });
    return;
  }

  const name = String(req.body?.name || '').trim();
  const unitPrice = Math.max(0, Math.round(Number(req.body?.unitPrice) || 0));
  if (!name || unitPrice <= 0) {
    res.status(400).json({ error: 'Nama item seragam dan harga satuan valid wajib diisi.' });
    return;
  }

  let availableSizesJson = existing.available_sizes;
  if (Array.isArray(req.body?.availableSizes)) {
    const cleaned = req.body.availableSizes
      .map((s: unknown) => String(s).trim())
      .filter((s: string) => s.length > 0);
    if (cleaned.length > 0) {
      availableSizesJson = JSON.stringify(cleaned);
    }
  }

  try {
    db.prepare(
      'UPDATE uniform_items SET name = ?, unit_price = ?, available_sizes = ? WHERE id = ?'
    ).run(name, unitPrice, availableSizesJson, id);
    logActivity(req.user!, 'UPDATE_UNIFORM', 'PPDB', `Mengubah item seragam ${name}.`);
    res.json({ ok: true });
  } catch {
    res.status(409).json({ error: 'Nama item seragam sudah digunakan.' });
  }
});

app.delete('/api/ppdb/uniforms/:id', requireAuth, requirePermission('module_ppdb'), (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'ID seragam tidak valid.' });
    return;
  }
  const existing = db
    .prepare('SELECT id, name FROM uniform_items WHERE id = ?')
    .get(id) as { id: number; name: string } | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Item seragam tidak ditemukan.' });
    return;
  }

  const usage = db
    .prepare('SELECT COUNT(*) as c FROM ppdb_order_items WHERE uniform_item_id = ?')
    .get(id) as { c: number };
  if (usage.c > 0) {
    res.status(409).json({
      error: `Item "${existing.name}" sudah dipakai pada ${usage.c} rincian pesanan siswa dan tidak dapat dihapus. Silakan edit nama atau harganya.`,
    });
    return;
  }

  db.prepare('DELETE FROM uniform_items WHERE id = ?').run(id);
  logActivity(req.user!, 'DELETE_UNIFORM', 'PPDB', `Menghapus item seragam ${existing.name}.`);
  res.json({ ok: true });
});

app.get('/api/ppdb/orders/template', requireAuth, requirePermission('module_ppdb'), (_req: Request, res: Response) => {
  const buf = buildPpdbOrderTemplateBuffer();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="Template_Pesanan_Seragam.xlsx"');
  res.send(buf);
});

app.get('/api/ppdb/orders/export', requireAuth, requirePermission('module_ppdb'), (_req: Request, res: Response) => {
  const buf = exportPpdbOrdersBuffer();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="Pesanan_Seragam_PPDB_${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.send(buf);
});

app.post(
  '/api/ppdb/orders/import',
  requireAuth,
  requirePermission('module_ppdb'),
  upload.single('file'),
  (req: Request, res: Response) => {
    if (!req.file) {
      res.status(400).json({ error: 'Silakan pilih file Excel (.xlsx) untuk diunggah.' });
      return;
    }
    const result = importPpdbOrdersFromBuffer(req.file.buffer, req.user!);
    res.status(result.ok ? 200 : 422).json(result);
  }
);

app.get('/api/ppdb/orders', requireAuth, requirePermission('module_ppdb'), (_req: Request, res: Response) => {
  const orders = db
    .prepare(
      `SELECT o.id, o.student_id as studentId, s.nisn as studentNisn, s.full_name as studentName,
              s.campus, c.name as className, m.name as majorName, o.academic_year_id as academicYearId,
              o.total_uniform_amount as totalUniformAmount, o.scholarship_name as scholarshipName,
              o.scholarship_amount as scholarshipAmount, o.net_bill_amount as netBillAmount,
              o.paid_amount as paidAmount, o.status, o.notes, o.updated_at as updatedAt
       FROM ppdb_orders o
       JOIN students s ON s.id = o.student_id
       JOIN classes c ON c.id = s.class_id
       JOIN majors m ON m.id = s.major_id
       ORDER BY o.updated_at DESC, o.id DESC`
    )
    .all() as Record<string, unknown>[];

  const itemsStmt = db.prepare(
    `SELECT i.uniform_item_id as uniformItemId, u.name as uniformName, i.size, i.quantity,
            i.unit_price as unitPrice, i.subtotal
     FROM ppdb_order_items i
     JOIN uniform_items u ON u.id = i.uniform_item_id
     WHERE i.order_id = ?`
  );
  const payStmt = db.prepare(
    `SELECT p.id, p.amount, p.payment_date as paymentDate, p.payment_method as paymentMethod,
            p.receipt_no as receiptNo, COALESCE(u.name, 'Bendahara') as recordedByName, p.notes
     FROM ppdb_payments p
     LEFT JOIN users u ON u.id = p.recorded_by
     WHERE p.order_id = ? ORDER BY p.id DESC`
  );

  const enriched = orders.map((o) => {
    const net = Number(o.netBillAmount) || 0;
    const paid = Number(o.paidAmount) || 0;
    return {
      ...o,
      remainingAmount: Math.max(0, net - paid),
      items: itemsStmt.all(o.id),
      payments: payStmt.all(o.id),
    };
  });

  res.json({ orders: enriched });
});

app.post('/api/ppdb/orders', requireAuth, requirePermission('module_ppdb'), (req: Request, res: Response) => {
  const { studentId, items, scholarshipName, scholarshipAmount, notes } = req.body || {};
  const sId = parsePositiveInt(studentId);
  if (!sId || !Array.isArray(items) || items.length === 0) {
    res.status(400).json({ error: 'Pilih siswa dan minimal 1 item seragam.' });
    return;
  }

  const student = db
    .prepare('SELECT id, full_name, academic_year_id FROM students WHERE id = ?')
    .get(sId) as { id: number; full_name: string; academic_year_id: number } | undefined;
  if (!student) {
    res.status(404).json({ error: 'Siswa tidak ditemukan.' });
    return;
  }

  // Hydrate authoritative unit prices from DB
  const resolvedItems: PpdbOrderItemInput[] = [];
  for (const raw of items) {
    const uId = parsePositiveInt(raw.uniformItemId);
    const qty = Math.max(1, Math.floor(Number(raw.quantity) || 1));
    const size = String(raw.size || 'L').trim();
    if (!uId) continue;
    const uRow = db
      .prepare('SELECT id, name, unit_price FROM uniform_items WHERE id = ?')
      .get(uId) as { id: number; name: string; unit_price: number } | undefined;
    if (!uRow) {
      res.status(400).json({ error: `Item seragam ID ${uId} tidak ditemukan.` });
      return;
    }
    resolvedItems.push({
      uniformItemId: uRow.id,
      uniformName: uRow.name,
      size,
      quantity: qty,
      unitPrice: uRow.unit_price,
    });
  }

  if (resolvedItems.length === 0) {
    res.status(400).json({ error: 'Daftar seragam tidak valid.' });
    return;
  }

  const totals = calculatePpdbTotals(resolvedItems, Number(scholarshipAmount) || 0);

  const tx = db.transaction(() => {
    const existing = db
      .prepare('SELECT id, paid_amount FROM ppdb_orders WHERE student_id = ? AND academic_year_id = ?')
      .get(student.id, student.academic_year_id) as { id: number; paid_amount: number } | undefined;

    let orderId: number;
    if (existing) {
      orderId = existing.id;
      const status = computePaymentStatus(totals.netBillAmount, existing.paid_amount);
      db.prepare(`
        UPDATE ppdb_orders SET
          total_uniform_amount = ?, scholarship_name = ?, scholarship_amount = ?,
          net_bill_amount = ?, status = ?, notes = ?, updated_at = datetime('now')
        WHERE id = ?
      `).run(
        totals.totalUniformAmount,
        String(scholarshipName || '').trim(),
        totals.appliedScholarship,
        totals.netBillAmount,
        status,
        String(notes || '').trim(),
        orderId
      );
      db.prepare('DELETE FROM ppdb_order_items WHERE order_id = ?').run(orderId);
    } else {
      const status = computePaymentStatus(totals.netBillAmount, 0);
      orderId = db
        .prepare(
          `INSERT INTO ppdb_orders (
            student_id, academic_year_id, total_uniform_amount, scholarship_name,
            scholarship_amount, net_bill_amount, paid_amount, status, notes, created_by
          ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
        )
        .run(
          student.id,
          student.academic_year_id,
          totals.totalUniformAmount,
          String(scholarshipName || '').trim(),
          totals.appliedScholarship,
          totals.netBillAmount,
          status,
          String(notes || '').trim(),
          req.user!.id
        ).lastInsertRowid as number;
    }

    const insItem = db.prepare(
      `INSERT INTO ppdb_order_items (order_id, uniform_item_id, size, quantity, unit_price, subtotal)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const item of resolvedItems) {
      insItem.run(
        orderId,
        item.uniformItemId,
        item.size,
        item.quantity,
        item.unitPrice,
        item.quantity * item.unitPrice
      );
    }

    // Mark student as PPDB new if not already
    db.prepare('UPDATE students SET is_ppdb_new = 1 WHERE id = ?').run(student.id);
    return orderId;
  });

  const orderId = tx();
  logActivity(
    req.user!,
    'SAVE_PPDB_ORDER',
    'PPDB',
    `Menyimpan pesanan seragam & beasiswa untuk ${student.full_name} (Net: Rp ${totals.netBillAmount}).`
  );
  res.status(201).json({ id: orderId });
});

app.post('/api/ppdb/orders/:id/payments', requireAuth, requirePermission('module_ppdb'), (req: Request, res: Response) => {
  const orderId = parsePositiveInt(req.params.id);
  const amount = Math.round(Number(req.body?.amount) || 0);
  const paymentMethod = String(req.body?.paymentMethod || 'Tunai').trim();
  const paymentDate = String(req.body?.paymentDate || new Date().toISOString().slice(0, 10));
  const notes = String(req.body?.notes || '').trim();

  if (!orderId || amount <= 0) {
    res.status(400).json({ error: 'Nominal pembayaran PPDB harus lebih dari 0.' });
    return;
  }

  const order = db
    .prepare('SELECT id, net_bill_amount, paid_amount FROM ppdb_orders WHERE id = ?')
    .get(orderId) as { id: number; net_bill_amount: number; paid_amount: number } | undefined;
  if (!order) {
    res.status(404).json({ error: 'Order PPDB tidak ditemukan.' });
    return;
  }

  const remaining = Math.max(0, order.net_bill_amount - order.paid_amount);
  if (amount > remaining) {
    res.status(400).json({ error: `Nominal melebihi sisa tagihan (maksimal Rp ${remaining}).` });
    return;
  }

  const receiptNo = `PPDB-${Date.now().toString().slice(-6)}`;
  const newPaid = order.paid_amount + amount;
  const newStatus = computePaymentStatus(order.net_bill_amount, newPaid);

  db.transaction(() => {
    db.prepare(
      `INSERT INTO ppdb_payments (order_id, amount, payment_date, payment_method, receipt_no, recorded_by, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(orderId, amount, paymentDate, paymentMethod, receiptNo, req.user!.id, notes);

    db.prepare(
      `UPDATE ppdb_orders SET paid_amount = ?, status = ?, updated_at = datetime('now') WHERE id = ?`
    ).run(newPaid, newStatus, orderId);
  })();

  logActivity(req.user!, 'PAY_PPDB', 'PPDB', `Pembayaran PPDB Order #${orderId} sebesar Rp ${amount} (${receiptNo}).`);
  res.status(201).json({ receiptNo, status: newStatus });
});

// ========================
// MODUL 2 & 3: SPP KAMPUS 1 & KAMPUS 2 (Strictly Campus Isolated!)
// ========================
app.get('/api/spp/bills', requireAuth, requirePermission('module_spp_campus_1', 'module_spp_campus_2'), (req: Request, res: Response) => {
  const user = req.user!;
  const requestedCampus = parsePositiveInt(req.query.campus) as CampusNumber | null;

  let targetCampus: CampusNumber | null = null;
  if (user.role === 'bendahara_spp_1') {
    if (requestedCampus === 2) {
      res.status(403).json({ error: 'Akses ditolak: Bendahara SPP Kampus 1 tidak dapat melihat data Kampus 2.' });
      return;
    }
    targetCampus = 1;
  } else if (user.role === 'bendahara_spp_2') {
    if (requestedCampus === 1) {
      res.status(403).json({ error: 'Akses ditolak: Bendahara SPP Kampus 2 tidak dapat melihat data Kampus 1.' });
      return;
    }
    targetCampus = 2;
  } else if (requestedCampus === 1 || requestedCampus === 2) {
    if (!assertCampusAccess(user, requestedCampus)) {
      res.status(403).json({ error: `Akses ditolak untuk Kampus ${requestedCampus}.` });
      return;
    }
    targetCampus = requestedCampus;
  }

  const where: string[] = ["b.bill_type = 'spp'"];
  const params: unknown[] = [];

  if (targetCampus) {
    where.push('s.campus = ?');
    params.push(targetCampus);
  }
  const classId = parsePositiveInt(req.query.classId);
  if (classId) {
    where.push('s.class_id = ?');
    params.push(classId);
  }
  const month = parsePositiveInt(req.query.month);
  if (month) {
    where.push('b.billing_month = ?');
    params.push(month);
  }
  const status = String(req.query.status || '').trim();
  if (status) {
    where.push('b.status = ?');
    params.push(status);
  }

  const rows = db
    .prepare(
      `SELECT b.id, b.student_id as studentId, s.nisn as studentNisn, s.full_name as studentName,
              s.campus, s.class_id as classId, c.name as className, m.name as majorName,
              b.bill_type as billType, b.title, b.billing_month as billingMonth,
              b.billing_year as billingYear, b.amount, b.paid_amount as paidAmount,
              b.status, b.due_date as dueDate, b.created_at as createdAt
       FROM bills b
       JOIN students s ON s.id = b.student_id
       JOIN classes c ON c.id = s.class_id
       JOIN majors m ON m.id = s.major_id
       WHERE ${where.join(' AND ')}
       ORDER BY b.billing_year DESC, b.billing_month DESC, s.full_name ASC`
    )
    .all(...params) as Record<string, unknown>[];

  const payStmt = db.prepare(
    `SELECT bp.id, bp.amount, bp.payment_date as paymentDate, bp.payment_method as paymentMethod,
            bp.receipt_no as receiptNo, COALESCE(u.name, 'Bendahara') as recordedByName, bp.notes
     FROM bill_payments bp
     LEFT JOIN users u ON u.id = bp.recorded_by
     WHERE bp.bill_id = ? ORDER BY bp.id DESC`
  );

  const bills = rows.map((r) => ({
    ...r,
    remainingAmount: Math.max(0, Number(r.amount) - Number(r.paidAmount)),
    payments: payStmt.all(r.id),
  }));

  res.json({ bills });
});

app.post('/api/spp/bills/generate-monthly', requireAuth, requirePermission('module_spp_campus_1', 'module_spp_campus_2'), (req: Request, res: Response) => {
  const user = req.user!;
  const campus = (parsePositiveInt(req.body?.campus) || user.assignedCampus || 1) as CampusNumber;
  const month = parsePositiveInt(req.body?.month);
  const year = parsePositiveInt(req.body?.year);
  const amount = Math.round(Number(req.body?.amount) || 0);
  const classId = parsePositiveInt(req.body?.classId);
  const title = String(req.body?.title || '').trim();

  if (campus !== 1 && campus !== 2) {
    res.status(400).json({ error: 'Kampus harus 1 atau 2.' });
    return;
  }
  if (!assertCampusAccess(user, campus)) {
    res.status(403).json({
      error: `Akses ditolak: Anda tidak berwenang menerbitkan SPP untuk Kampus ${campus}.`,
    });
    return;
  }
  if (!month || month < 1 || month > 12 || !year || amount <= 0 || !title) {
    res.status(400).json({ error: 'Bulan, tahun, judul tagihan, dan nominal valid wajib diisi.' });
    return;
  }

  const studentWhere = ["status = 'aktif'", 'campus = ?'];
  const studentParams: unknown[] = [campus];
  if (classId) {
    studentWhere.push('class_id = ?');
    studentParams.push(classId);
  }

  const targetStudents = db
    .prepare(`SELECT id FROM students WHERE ${studentWhere.join(' AND ')}`)
    .all(...studentParams) as { id: number }[];

  if (targetStudents.length === 0) {
    res.status(404).json({ error: 'Tidak ada siswa aktif yang sesuai pada kampus/kelas tersebut.' });
    return;
  }

  const dueDate = `${year}-${String(month).padStart(2, '0')}-20`;
  let createdCount = 0;

  const checkExisting = db.prepare(
    `SELECT id FROM bills WHERE student_id = ? AND bill_type = 'spp' AND billing_month = ? AND billing_year = ?`
  );
  const insertBill = db.prepare(
    `INSERT INTO bills (
      student_id, bill_type, campus, title, billing_month, billing_year,
      amount, paid_amount, status, due_date, created_by
    ) VALUES (?, 'spp', ?, ?, ?, ?, ?, 0, 'belum_lunas', ?, ?)`
  );

  db.transaction(() => {
    for (const s of targetStudents) {
      const exists = checkExisting.get(s.id, month, year);
      if (!exists) {
        insertBill.run(s.id, campus, title, month, year, amount, dueDate, user.id);
        createdCount += 1;
      }
    }
  })();

  logActivity(
    user,
    'GENERATE_SPP_MONTHLY',
    `SPP Kampus ${campus}`,
    `Menerbitkan ${createdCount} tagihan ${title} untuk Kampus ${campus}.`
  );

  res.status(201).json({ createdCount });
});

app.post('/api/spp/bills/:id/payments', requireAuth, requirePermission('module_spp_campus_1', 'module_spp_campus_2'), (req: Request, res: Response) => {
  const user = req.user!;
  const billId = parsePositiveInt(req.params.id);
  const amount = Math.round(Number(req.body?.amount) || 0);
  const paymentMethod = String(req.body?.paymentMethod || 'Tunai').trim();
  const paymentDate = String(req.body?.paymentDate || new Date().toISOString().slice(0, 10));
  const notes = String(req.body?.notes || '').trim();

  if (!billId || amount <= 0) {
    res.status(400).json({ error: 'Nominal pembayaran SPP harus lebih dari 0.' });
    return;
  }

  const bill = db
    .prepare(
      `SELECT b.id, b.bill_type, b.amount, b.paid_amount, s.campus, s.full_name
       FROM bills b JOIN students s ON s.id = b.student_id WHERE b.id = ?`
    )
    .get(billId) as
    | { id: number; bill_type: string; amount: number; paid_amount: number; campus: CampusNumber; full_name: string }
    | undefined;

  if (!bill || bill.bill_type !== 'spp') {
    res.status(404).json({ error: 'Tagihan SPP tidak ditemukan.' });
    return;
  }
  if (!assertCampusAccess(user, bill.campus)) {
    res.status(403).json({
      error: `Akses ditolak: Tagihan ini milik siswa Kampus ${bill.campus}.`,
    });
    return;
  }

  const remaining = Math.max(0, bill.amount - bill.paid_amount);
  if (amount > remaining) {
    res.status(400).json({ error: `Nominal melebihi sisa tagihan (maksimal Rp ${remaining}).` });
    return;
  }

  const newPaid = bill.paid_amount + amount;
  const newStatus: PaymentStatus = computePaymentStatus(bill.amount, newPaid);
  const receiptNo = `SPP-K${bill.campus}-${Date.now().toString().slice(-6)}`;

  db.transaction(() => {
    db.prepare(
      `INSERT INTO bill_payments (bill_id, amount, payment_date, payment_method, receipt_no, recorded_by, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(billId, amount, paymentDate, paymentMethod, receiptNo, user.id, notes);

    db.prepare('UPDATE bills SET paid_amount = ?, status = ? WHERE id = ?').run(newPaid, newStatus, billId);
  })();

  logActivity(
    user,
    'PAY_SPP',
    `SPP Kampus ${bill.campus}`,
    `Pembayaran SPP ${bill.full_name} Rp ${amount} (${receiptNo}).`
  );

  res.status(201).json({ receiptNo, status: newStatus });
});

// ========================
// MODUL 4: DANA PENGEMBANGAN (Bendahara 4 OR Delegated Users!)
// ========================
app.get('/api/pengembangan/bills', requireAuth, requirePermission('module_pengembangan'), (req: Request, res: Response) => {
  const campus = parsePositiveInt(req.query.campus);
  const status = String(req.query.status || '').trim();

  const where: string[] = ["b.bill_type = 'pengembangan'"];
  const params: unknown[] = [];

  if (campus === 1 || campus === 2) {
    where.push('s.campus = ?');
    params.push(campus);
  }
  if (status) {
    where.push('b.status = ?');
    params.push(status);
  }

  const rows = db
    .prepare(
      `SELECT b.id, b.student_id as studentId, s.nisn as studentNisn, s.full_name as studentName,
              s.campus, s.class_id as classId, c.name as className, m.name as majorName,
              b.bill_type as billType, b.title, b.billing_month as billingMonth,
              b.billing_year as billingYear, b.amount, b.paid_amount as paidAmount,
              b.status, b.due_date as dueDate, b.created_at as createdAt
       FROM bills b
       JOIN students s ON s.id = b.student_id
       JOIN classes c ON c.id = s.class_id
       JOIN majors m ON m.id = s.major_id
       WHERE ${where.join(' AND ')}
       ORDER BY b.id DESC`
    )
    .all(...params) as Record<string, unknown>[];

  const payStmt = db.prepare(
    `SELECT bp.id, bp.amount, bp.payment_date as paymentDate, bp.payment_method as paymentMethod,
            bp.receipt_no as receiptNo, COALESCE(u.name, 'Bendahara') as recordedByName, bp.notes
     FROM bill_payments bp
     LEFT JOIN users u ON u.id = bp.recorded_by
     WHERE bp.bill_id = ? ORDER BY bp.id DESC`
  );

  const bills = rows.map((r) => ({
    ...r,
    remainingAmount: Math.max(0, Number(r.amount) - Number(r.paidAmount)),
    payments: payStmt.all(r.id),
  }));

  res.json({ bills });
});

app.post('/api/pengembangan/bills', requireAuth, requirePermission('module_pengembangan'), (req: Request, res: Response) => {
  const { studentId, classId, campus, title, amount, billingYear, dueDate } = req.body || {};
  const cleanAmount = Math.round(Number(amount) || 0);
  const cleanTitle = String(title || '').trim();
  const cleanYear = parsePositiveInt(billingYear) || new Date().getFullYear();
  const cleanDue = String(dueDate || `${cleanYear}-11-30`);

  if (!cleanTitle || cleanAmount <= 0) {
    res.status(400).json({ error: 'Judul tagihan pengembangan dan nominal positif wajib diisi.' });
    return;
  }

  let targets: { id: number; campus: CampusNumber }[] = [];
  if (parsePositiveInt(studentId)) {
    const s = db
      .prepare('SELECT id, campus FROM students WHERE id = ?')
      .get(Number(studentId)) as { id: number; campus: CampusNumber } | undefined;
    if (s) targets = [s];
  } else {
    const where = ["status = 'aktif'"];
    const params: unknown[] = [];
    if (parsePositiveInt(classId)) {
      where.push('class_id = ?');
      params.push(Number(classId));
    }
    if (campus === 1 || campus === 2) {
      where.push('campus = ?');
      params.push(campus);
    }
    targets = db
      .prepare(`SELECT id, campus FROM students WHERE ${where.join(' AND ')}`)
      .all(...params) as { id: number; campus: CampusNumber }[];
  }

  if (targets.length === 0) {
    res.status(404).json({ error: 'Tidak ada siswa target yang ditemukan.' });
    return;
  }

  const ins = db.prepare(
    `INSERT INTO bills (
      student_id, bill_type, campus, title, billing_month, billing_year,
      amount, paid_amount, status, due_date, created_by
    ) VALUES (?, 'pengembangan', ?, ?, NULL, ?, ?, 0, 'belum_lunas', ?, ?)`
  );

  db.transaction(() => {
    for (const t of targets) {
      ins.run(t.id, t.campus, cleanTitle, cleanYear, cleanAmount, cleanDue, req.user!.id);
    }
  })();

  logActivity(
    req.user!,
    'CREATE_PENGEMBANGAN_BILL',
    'Pengembangan',
    `Menerbitkan tagihan "${cleanTitle}" untuk ${targets.length} siswa (Rp ${cleanAmount}).`
  );

  res.status(201).json({ createdCount: targets.length });
});

app.post('/api/pengembangan/bills/:id/payments', requireAuth, requirePermission('module_pengembangan'), (req: Request, res: Response) => {
  const billId = parsePositiveInt(req.params.id);
  const amount = Math.round(Number(req.body?.amount) || 0);
  const paymentMethod = String(req.body?.paymentMethod || 'Transfer Bank').trim();
  const paymentDate = String(req.body?.paymentDate || new Date().toISOString().slice(0, 10));
  const notes = String(req.body?.notes || '').trim();

  if (!billId || amount <= 0) {
    res.status(400).json({ error: 'Nominal pembayaran harus lebih dari 0.' });
    return;
  }

  const bill = db
    .prepare(
      `SELECT b.id, b.bill_type, b.amount, b.paid_amount, s.full_name
       FROM bills b JOIN students s ON s.id = b.student_id WHERE b.id = ?`
    )
    .get(billId) as
    | { id: number; bill_type: string; amount: number; paid_amount: number; full_name: string }
    | undefined;

  if (!bill || bill.bill_type !== 'pengembangan') {
    res.status(404).json({ error: 'Tagihan pengembangan tidak ditemukan.' });
    return;
  }

  const remaining = Math.max(0, bill.amount - bill.paid_amount);
  if (amount > remaining) {
    res.status(400).json({ error: `Nominal melebihi sisa tagihan (maksimal Rp ${remaining}).` });
    return;
  }

  const newPaid = bill.paid_amount + amount;
  const newStatus = computePaymentStatus(bill.amount, newPaid);
  const receiptNo = `DEV-${Date.now().toString().slice(-6)}`;

  db.transaction(() => {
    db.prepare(
      `INSERT INTO bill_payments (bill_id, amount, payment_date, payment_method, receipt_no, recorded_by, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(billId, amount, paymentDate, paymentMethod, receiptNo, req.user!.id, notes);

    db.prepare('UPDATE bills SET paid_amount = ?, status = ? WHERE id = ?').run(newPaid, newStatus, billId);
  })();

  logActivity(
    req.user!,
    'PAY_PENGEMBANGAN',
    'Pengembangan',
    `Pembayaran Pengembangan ${bill.full_name} Rp ${amount} (${receiptNo}).`
  );

  res.status(201).json({ receiptNo, status: newStatus });
});

// ========================
// IMPORT DATA MASSAL (EXCEL)
// ========================
app.get('/api/import/template/:type', requireAuth, (req: Request, res: Response) => {
  const type = req.params.type;
  if (type === 'students') {
    const buf = buildStudentTemplateBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="Template_Master_Siswa.xlsx"');
    res.send(buf);
    return;
  }
  if (type === 'bills') {
    const buf = buildBillTemplateBuffer(req.user!);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="Template_Tagihan_Massal.xlsx"');
    res.send(buf);
    return;
  }
  if (type === 'uniform_catalog') {
    const buf = buildUniformCatalogTemplateBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="Template_Katalog_Seragam.xlsx"');
    res.send(buf);
    return;
  }
  if (type === 'ppdb_orders') {
    const buf = buildPpdbOrderTemplateBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="Template_Pesanan_Seragam.xlsx"');
    res.send(buf);
    return;
  }
  res.status(400).json({ error: 'Tipe template tidak dikenali.' });
});

app.post(
  '/api/import/upload/:type',
  requireAuth,
  upload.single('file'),
  (req: Request, res: Response) => {
    const type = req.params.type;
    const user = req.user!;
    if (!req.file) {
      res.status(400).json({ error: 'Silakan pilih file Excel (.xlsx) untuk diunggah.' });
      return;
    }

    if (type === 'students') {
      if (user.role !== 'super_admin' && !user.effectivePermissions.includes('module_master_data')) {
        res.status(403).json({
          error: 'Akses ditolak: Hanya Super Admin atau staf dengan hak akses Master Data yang dapat mengimpor Master Siswa.',
        });
        return;
      }
      const result = importStudentsFromBuffer(req.file.buffer, user);
      res.status(result.ok ? 200 : 422).json(result);
      return;
    }

    if (type === 'bills') {
      if (
        user.role !== 'super_admin' &&
        !user.effectivePermissions.includes('module_import') &&
        !user.effectivePermissions.includes('module_spp_campus_1') &&
        !user.effectivePermissions.includes('module_spp_campus_2') &&
        !user.effectivePermissions.includes('module_pengembangan')
      ) {
        res.status(403).json({ error: 'Akses ditolak untuk import tagihan massal.' });
        return;
      }
      const result = importBillsFromBuffer(req.file.buffer, user);
      res.status(result.ok ? 200 : 422).json(result);
      return;
    }

    if (type === 'uniform_catalog') {
      if (user.role !== 'super_admin' && !user.effectivePermissions.includes('module_ppdb')) {
        res.status(403).json({ error: 'Akses ditolak untuk import katalog seragam.' });
        return;
      }
      const result = importUniformCatalogFromBuffer(req.file.buffer, user);
      res.status(result.ok ? 200 : 422).json(result);
      return;
    }

    if (type === 'ppdb_orders') {
      if (user.role !== 'super_admin' && !user.effectivePermissions.includes('module_ppdb')) {
        res.status(403).json({ error: 'Akses ditolak untuk import pesanan seragam PPDB.' });
        return;
      }
      const result = importPpdbOrdersFromBuffer(req.file.buffer, user);
      res.status(result.ok ? 200 : 422).json(result);
      return;
    }

    res.status(400).json({ error: 'Tipe import tidak dikenali.' });
  }
);

// ========================
// LAPORAN TERPADU & EXPORT RESMI (PDF, EXCEL, WORD)
// ========================
function parseReportFilters(query: Request['query']) {
  const campusRaw = parsePositiveInt(query.campus);
  const statusRaw = String(query.status || '').trim();
  const scopeRaw = String(query.scope || 'terpadu').trim();
  const validScopes: ReportScope[] = ['ppdb', 'spp_1', 'spp_2', 'pengembangan', 'terpadu'];
  const scope: ReportScope = validScopes.includes(scopeRaw as ReportScope)
    ? (scopeRaw as ReportScope)
    : 'terpadu';

  const validStatus: PaymentStatus | null =
    statusRaw === 'lunas' || statusRaw === 'cicilan' || statusRaw === 'belum_lunas'
      ? statusRaw
      : null;

  return {
    scope,
    month: parsePositiveInt(query.month),
    year: parsePositiveInt(query.year),
    campus: campusRaw === 1 || campusRaw === 2 ? (campusRaw as CampusNumber) : null,
    majorId: parsePositiveInt(query.majorId),
    classId: parsePositiveInt(query.classId),
    status: validStatus,
    studentId: parsePositiveInt(query.studentId),
  };
}

app.get('/api/reports/integrated', requireAuth, (req: Request, res: Response) => {
  const filters = parseReportFilters(req.query);
  if (!canAccessReportScope(req.user!.role, req.user!.effectivePermissions, filters.scope)) {
    res.status(403).json({
      error:
        filters.scope === 'terpadu'
          ? 'Akses ditolak: Menu Laporan Terpadu hanya aktif jika diberikan hak akses oleh Super Admin.'
          : 'Akses ditolak: Anda tidak memiliki hak akses untuk laporan modul ini.',
    });
    return;
  }
  const report = queryIntegratedReport(filters, req.user!);
  const schoolProfile = getSchoolProfile();
  res.json({ report, schoolProfile });
});

app.get('/api/reports/export/:format', requireAuth, async (req: Request, res: Response) => {
  const format = String(req.params.format || '').toLowerCase();
  const mode = req.query.mode === 'class' ? 'class' : 'student';
  const filters = parseReportFilters(req.query);

  if (!canAccessReportScope(req.user!.role, req.user!.effectivePermissions, filters.scope)) {
    res.status(403).json({
      error: 'Akses ditolak: Anda tidak memiliki hak akses untuk mengekspor laporan ini.',
    });
    return;
  }

  const report = queryIntegratedReport(filters, req.user!);
  const school = getSchoolProfile();
  const stamp = new Date().toISOString().slice(0, 10);

  try {
    if (format === 'xlsx') {
      const buf = generateReportExcelBuffer(report, mode, school);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="Laporan_${filters.scope}_${mode}_${stamp}.xlsx"`
      );
      res.send(buf);
      return;
    }

    if (format === 'pdf') {
      const buf = await generateReportPdfBuffer(report, mode, school, req.user!);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="Laporan_${filters.scope}_${mode}_${stamp}.pdf"`
      );
      res.send(buf);
      return;
    }

    if (format === 'docx') {
      const buf = await generateReportDocxBuffer(report, mode, school, req.user!);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="Laporan_${filters.scope}_${mode}_${stamp}.docx"`
      );
      res.send(buf);
      return;
    }

    res.status(400).json({ error: 'Format export tidak didukung. Gunakan pdf, xlsx, atau docx.' });
  } catch (err) {
    console.error('Export error:', err);
    res.status(500).json({ error: 'Gagal menghasilkan dokumen laporan.' });
  }
});

// ========================
// EXPENSES (PENGELUARAN PER ROLE BENDAHARA & SUPER ADMIN)
// ========================
function parseExpenseScopeParam(raw: unknown): ExpenseScope | null {
  const val = String(raw || '').trim();
  if (val === 'ppdb' || val === 'spp_1' || val === 'spp_2' || val === 'pengembangan') {
    return val;
  }
  return null;
}

function parseExpenseFilters(query: Request['query']): {
  filters: ExpenseFilterParams;
  requestedInvalidScope: string | null;
} {
  const rawScope = String(query.scope || '').trim();
  const parsedScope = parseExpenseScopeParam(rawScope);
  const startRaw = String(query.startDate || '').trim();
  const endRaw = String(query.endDate || '').trim();
  const catRaw = String(query.category || '').trim();
  const searchRaw = String(query.search || '').trim();

  return {
    filters: {
      scope: parsedScope,
      month: parsePositiveInt(query.month),
      year: parsePositiveInt(query.year),
      startDate: /^\d{4}-\d{2}-\d{2}$/.test(startRaw) ? startRaw : null,
      endDate: /^\d{4}-\d{2}-\d{2}$/.test(endRaw) ? endRaw : null,
      category: catRaw || null,
      search: searchRaw || null,
    },
    requestedInvalidScope: rawScope && rawScope !== 'all' ? (parsedScope ? null : rawScope) : null,
  };
}

function buildExpensePeriodLabel(filters: ExpenseFilterParams): string {
  const months = [
    '',
    'Januari',
    'Februari',
    'Maret',
    'April',
    'Mei',
    'Juni',
    'Juli',
    'Agustus',
    'September',
    'Oktober',
    'November',
    'Desember',
  ];
  if (filters.startDate || filters.endDate) {
    return `${filters.startDate || '...'} s.d. ${filters.endDate || '...'}`;
  }
  if (filters.month && filters.year) {
    return `${months[filters.month] || filters.month} ${filters.year}`;
  }
  if (filters.month) {
    return `Bulan ${months[filters.month] || filters.month}`;
  }
  if (filters.year) {
    return `Tahun ${filters.year}`;
  }
  return 'Semua Periode';
}

app.get('/api/expenses', requireAuth, (req: Request, res: Response) => {
  const allowedScopes = getAllowedExpenseScopes(req.user!.role, req.user!.effectivePermissions);
  if (allowedScopes.length === 0) {
    res.status(403).json({ error: 'Akses ditolak: Anda tidak memiliki akses modul pengeluaran.' });
    return;
  }

  const { filters, requestedInvalidScope } = parseExpenseFilters(req.query);
  if (requestedInvalidScope) {
    res.status(400).json({ error: 'Pos pengeluaran tidak valid.' });
    return;
  }
  if (filters.scope && !canAccessExpenseScope(req.user!.role, req.user!.effectivePermissions, filters.scope)) {
    res.status(403).json({
      error: 'Akses ditolak: Anda tidak berhak melihat pengeluaran pos dana ini.',
    });
    return;
  }

  const result = queryExpenses(req.user!, filters);
  const schoolProfile = getSchoolProfile();
  res.json({ ...result, schoolProfile });
});

app.get('/api/expenses/export', requireAuth, async (req: Request, res: Response) => {
  const allowedScopes = getAllowedExpenseScopes(req.user!.role, req.user!.effectivePermissions);
  if (allowedScopes.length === 0) {
    res.status(403).json({ error: 'Akses ditolak: Anda tidak memiliki akses export pengeluaran.' });
    return;
  }

  const format = String(req.query.format || 'xlsx').toLowerCase();
  const { filters, requestedInvalidScope } = parseExpenseFilters(req.query);
  if (requestedInvalidScope) {
    res.status(400).json({ error: 'Pos pengeluaran tidak valid.' });
    return;
  }
  if (filters.scope && !canAccessExpenseScope(req.user!.role, req.user!.effectivePermissions, filters.scope)) {
    res.status(403).json({
      error: 'Akses ditolak: Anda tidak berhak mengekspor pengeluaran pos dana ini.',
    });
    return;
  }

  const result = queryExpenses(req.user!, filters);
  const school = getSchoolProfile();
  const scopeLabel = filters.scope
    ? EXPENSE_SCOPE_LABELS[filters.scope]
    : allowedScopes.length === 1
    ? EXPENSE_SCOPE_LABELS[allowedScopes[0] as ExpenseScope]
    : 'Semua Pos Bendahara';
  const titleLabel = `Rekap Laporan Pengeluaran (${scopeLabel})`;
  const periodLabel = buildExpensePeriodLabel(filters);
  const stamp = new Date().toISOString().slice(0, 10);
  const safeScope = filters.scope || (allowedScopes.length === 1 ? allowedScopes[0] : 'semua_pos');

  try {
    if (format === 'xlsx') {
      const buf = generateExpenseRecapExcelBuffer(
        result.expenses,
        result.categoryRecap,
        result.scopeRecap,
        school,
        titleLabel,
        periodLabel
      );
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="Rekap_Pengeluaran_${safeScope}_${stamp}.xlsx"`
      );
      res.send(buf);
      return;
    }

    if (format === 'pdf') {
      const buf = await generateExpenseRecapPdfBuffer(
        result.expenses,
        result.categoryRecap,
        school,
        req.user!,
        titleLabel,
        periodLabel,
        scopeLabel
      );
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="Rekap_Pengeluaran_${safeScope}_${stamp}.pdf"`
      );
      res.send(buf);
      return;
    }

    res.status(400).json({ error: 'Format export pengeluaran harus xlsx atau pdf.' });
  } catch (err) {
    console.error('Expense export error:', err);
    res.status(500).json({ error: 'Gagal mengekspor laporan pengeluaran.' });
  }
});

app.get('/api/expenses/:id/receipt-pdf', requireAuth, async (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'ID pengeluaran tidak valid.' });
    return;
  }

  const expense = getExpenseById(id);
  if (!expense) {
    res.status(404).json({ error: 'Data pengeluaran tidak ditemukan.' });
    return;
  }

  if (!canAccessExpenseScope(req.user!.role, req.user!.effectivePermissions, expense.expenseScope)) {
    res.status(403).json({
      error: 'Akses ditolak: Anda tidak berhak mencetak bukti pengeluaran pos dana ini.',
    });
    return;
  }

  try {
    const school = getSchoolProfile();
    const buf = await generateExpenseReceiptPdfBuffer(expense, school);
    const cleanVoucher = expense.voucherNo.replace(/[^A-Za-z0-9_-]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Bukti_Pengeluaran_${cleanVoucher}.pdf"`
    );
    res.send(buf);
  } catch (err) {
    console.error('Receipt PDF error:', err);
    res.status(500).json({ error: 'Gagal menghasilkan PDF bukti pengeluaran.' });
  }
});

app.post('/api/expenses', requireAuth, (req: Request, res: Response) => {
  const allowedScopes = getAllowedExpenseScopes(req.user!.role, req.user!.effectivePermissions);
  if (allowedScopes.length === 0) {
    res.status(403).json({ error: 'Akses ditolak: Anda tidak memiliki akses mencatat pengeluaran.' });
    return;
  }

  const rawScope = req.body?.expenseScope || allowedScopes[0];
  const expenseScope = parseExpenseScopeParam(rawScope);
  if (!expenseScope) {
    res.status(400).json({ error: 'Pos dana pengeluaran tidak valid.' });
    return;
  }

  if (!canAccessExpenseScope(req.user!.role, req.user!.effectivePermissions, expenseScope)) {
    res.status(403).json({
      error: 'Akses ditolak: Anda tidak berhak mencatat pengeluaran pada pos dana ini.',
    });
    return;
  }

  const title = String(req.body?.title || '').trim();
  const recipientName = String(req.body?.recipientName || '').trim();
  const category = String(req.body?.category || '').trim() || 'Operasional Sekolah';
  const amount = Math.round(Number(req.body?.amount) || 0);
  const expenseDate = String(req.body?.expenseDate || '').trim() || new Date().toISOString().slice(0, 10);
  const paymentMethod = String(req.body?.paymentMethod || 'Tunai').trim() || 'Tunai';
  const notes = String(req.body?.notes || '').trim();
  const requestedVoucher = String(req.body?.voucherNo || '').trim().toUpperCase();

  if (!title) {
    res.status(400).json({ error: 'Uraian / keperluan pengeluaran wajib diisi.' });
    return;
  }
  if (!recipientName) {
    res.status(400).json({ error: 'Nama penerima / vendor wajib diisi.' });
    return;
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    res.status(400).json({ error: 'Nominal pengeluaran harus lebih dari Rp 0.' });
    return;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expenseDate)) {
    res.status(400).json({ error: 'Format tanggal harus YYYY-MM-DD.' });
    return;
  }

  const voucherNo = requestedVoucher || generateNextVoucherNo(expenseScope, expenseDate);
  const dup = db.prepare('SELECT id FROM expenses WHERE voucher_no = ?').get(voucherNo);
  if (dup) {
    res.status(409).json({ error: `Nomor bukti "${voucherNo}" sudah digunakan.` });
    return;
  }

  const info = db
    .prepare(
      `INSERT INTO expenses (
        voucher_no, expense_scope, category, title, recipient_name, amount,
        expense_date, payment_method, notes, recorded_by, recorded_by_name,
        recorded_by_nip, recorded_by_role
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      voucherNo,
      expenseScope,
      category,
      title,
      recipientName,
      amount,
      expenseDate,
      paymentMethod,
      notes,
      req.user!.id,
      req.user!.name,
      req.user!.nipNiy || '-',
      req.user!.role
    );

  const created = getExpenseById(Number(info.lastInsertRowid));
  logActivity(
    req.user!,
    'CREATE_EXPENSE',
    `Pengeluaran (${EXPENSE_SCOPE_LABELS[expenseScope]})`,
    `Mencatat pengeluaran ${voucherNo}: ${title} kepada ${recipientName} sebesar Rp ${amount.toLocaleString('id-ID')}.`
  );

  res.status(201).json({ expense: created });
});

app.put('/api/expenses/:id', requireAuth, (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'ID pengeluaran tidak valid.' });
    return;
  }

  const existing = getExpenseById(id);
  if (!existing) {
    res.status(404).json({ error: 'Data pengeluaran tidak ditemukan.' });
    return;
  }

  if (!canAccessExpenseScope(req.user!.role, req.user!.effectivePermissions, existing.expenseScope)) {
    res.status(403).json({
      error: 'Akses ditolak: Anda tidak berhak mengubah pengeluaran pos dana ini.',
    });
    return;
  }

  const targetScope = parseExpenseScopeParam(req.body?.expenseScope || existing.expenseScope);
  if (!targetScope) {
    res.status(400).json({ error: 'Pos dana pengeluaran tidak valid.' });
    return;
  }
  if (!canAccessExpenseScope(req.user!.role, req.user!.effectivePermissions, targetScope)) {
    res.status(403).json({
      error: 'Akses ditolak: Anda tidak berhak memindahkan pengeluaran ke pos dana tersebut.',
    });
    return;
  }

  const title = String(req.body?.title ?? existing.title).trim();
  const recipientName = String(req.body?.recipientName ?? existing.recipientName).trim();
  const category = String(req.body?.category ?? existing.category).trim();
  const amount = Math.round(Number(req.body?.amount ?? existing.amount) || 0);
  const expenseDate = String(req.body?.expenseDate ?? existing.expenseDate).trim();
  const paymentMethod = String(req.body?.paymentMethod ?? existing.paymentMethod).trim() || 'Tunai';
  const notes = String(req.body?.notes ?? existing.notes).trim();
  const voucherNo = String(req.body?.voucherNo ?? existing.voucherNo).trim().toUpperCase();

  if (!voucherNo || !title || !recipientName || !category) {
    res.status(400).json({ error: 'No. bukti, uraian, kategori, dan penerima wajib diisi.' });
    return;
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    res.status(400).json({ error: 'Nominal pengeluaran harus lebih dari Rp 0.' });
    return;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expenseDate)) {
    res.status(400).json({ error: 'Format tanggal harus YYYY-MM-DD.' });
    return;
  }

  const dup = db
    .prepare('SELECT id FROM expenses WHERE voucher_no = ? AND id != ?')
    .get(voucherNo, id);
  if (dup) {
    res.status(409).json({ error: `Nomor bukti "${voucherNo}" sudah dipakai transaksi lain.` });
    return;
  }

  db.prepare(
    `UPDATE expenses
     SET voucher_no = ?, expense_scope = ?, category = ?, title = ?,
         recipient_name = ?, amount = ?, expense_date = ?, payment_method = ?,
         notes = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).run(
    voucherNo,
    targetScope,
    category,
    title,
    recipientName,
    amount,
    expenseDate,
    paymentMethod,
    notes,
    id
  );

  const updated = getExpenseById(id);
  logActivity(
    req.user!,
    'UPDATE_EXPENSE',
    `Pengeluaran (${EXPENSE_SCOPE_LABELS[targetScope]})`,
    `Memperbarui pengeluaran ${voucherNo}: ${title} (${recipientName}) menjadi Rp ${amount.toLocaleString('id-ID')}.`
  );

  res.json({ expense: updated });
});

app.delete('/api/expenses/:id', requireAuth, (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'ID pengeluaran tidak valid.' });
    return;
  }

  const existing = getExpenseById(id);
  if (!existing) {
    res.status(404).json({ error: 'Data pengeluaran tidak ditemukan.' });
    return;
  }

  if (!canAccessExpenseScope(req.user!.role, req.user!.effectivePermissions, existing.expenseScope)) {
    res.status(403).json({
      error: 'Akses ditolak: Anda tidak berhak menghapus pengeluaran pos dana ini.',
    });
    return;
  }

  db.prepare('DELETE FROM expenses WHERE id = ?').run(id);
  logActivity(
    req.user!,
    'DELETE_EXPENSE',
    `Pengeluaran (${EXPENSE_SCOPE_LABELS[existing.expenseScope]})`,
    `Menghapus pengeluaran ${existing.voucherNo}: ${existing.title}.`
  );

  res.json({ ok: true });
});

// ========================
// VITE / STATIC SPA SERVING
// ========================
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req: Request, res: Response) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`SIAKAD Keuangan server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
