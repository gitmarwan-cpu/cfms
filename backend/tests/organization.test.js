'use strict';

const { createUserWithRole, createOrganization, prisma } = require('./setup');
const request = require('supertest');
const { default: app } = require('../src/app');
const { decryptSecret, isEncryptedSecretFormat, resolveEncryptionKey } = require('../src/utils/encryption');
const {
  WHATSAPP_API_KEY_MAX_LENGTH,
  WHATSAPP_PHONE_NUMBER_ID_MAX_LENGTH,
} = require('../src/validations/organizationValidation');

describe('Organization Settings API', () => {
  let adminToken;
  let organization;
  let foreignAdminToken;
  let foreignOrganization;
  const testEncryptionKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const previousEncryptionKey = process.env.SETTINGS_ENCRYPTION_KEY;

  beforeAll(async () => {
    process.env.SETTINGS_ENCRYPTION_KEY = testEncryptionKey;
    organization = await createOrganization({ legalName: 'مؤسسة تجريبية للاختبار', slug: 'test-org-settings' });
    await prisma.organizations.update({
      where: { id: organization.id },
      data: { primary_color: '#0e5f66' },
    });

    const { user } = await createUserWithRole(
      { fullName: 'مدير المؤسسة', email: 'org.admin@cfms.local', roleCode: 'admin', organizationId: organization.id },
      'Password123'
    );

    const res = await request(app).post('/api/auth/login').send({ email: user.email, password: 'Password123' });
    adminToken = res.body.data.token;

    foreignOrganization = await createOrganization({ legalName: 'مؤسسة أجنبية للاختبار', slug: 'test-org-settings-foreign' });
    const { user: foreignUser } = await createUserWithRole(
      { fullName: 'مدير المؤسسة الأجنبية', email: 'org.admin.foreign@cfms.local', roleCode: 'admin', organizationId: foreignOrganization.id },
      'Password123'
    );
    const foreignLogin = await request(app).post('/api/auth/login').send({ email: foreignUser.email, password: 'Password123' });
    foreignAdminToken = foreignLogin.body.data.token;
  });

  afterAll(() => {
    if (previousEncryptionKey === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
    else process.env.SETTINGS_ENCRYPTION_KEY = previousEncryptionKey;
  });

  it('يعيد إعدادات المؤسسة العامة (الهوية البصرية) عبر البوابة العامة بدون مصادقة', async () => {
    const res = await request(app).get(`/api/public/${organization.slug}/organization`);
    expect(res.status).toBe(200);
    expect(res.body.data.legalName).toBe('مؤسسة تجريبية للاختبار');
    expect(res.body.data.primaryColor).toBe('#0e5f66');
  });

  it('يرفض جلب إعدادات المؤسسة الإدارية بدون توكن', async () => {
    const res = await request(app).get('/api/organization');
    expect(res.status).toBe(401);
  });

  it('يسمح للـ admin بتحديث الهوية البصرية والألوان (بلا الحاجة لتمرير أي معرّف مؤسسة)', async () => {
    const res = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ primaryColor: '#123456', shortName: 'NewShort' });

    expect(res.status).toBe(200);
    expect(res.body.data.primaryColor).toBe('#123456');
    expect(res.body.data.shortName).toBe('NewShort');

    const audit = await prisma.audit_logs.findFirst({
      where: { organization_id: organization.id, action: 'organization.updated', entity_id: organization.id },
      orderBy: { created_at: 'desc' },
    });
    expect(audit).not.toBeNull();
  });

  it('يرفض ربط المؤسسة بمحافظة لا تنتمي إلى الدولة المحددة', async () => {
    const otherCountry = await prisma.countries.create({
      data: {
        iso2: 'ZZ',
        iso3: 'ZZZ',
        name_ar: 'دولة اختبارية',
        name_en: 'Test Country',
        create_date: new Date(),
        write_date: new Date(),
      },
    });
    const ibb = await prisma.governorates.findFirst({ where: { name_en: 'Ibb' } });

    const res = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ countryId: otherCountry.id, governorateId: ibb.id });

    expect(res.status).toBe(422);
    expect(res.body.message).toContain('لا تنتمي');
  });

  it('يرفض تحديث الألوان بصيغة hex غير صالحة', async () => {
    const res = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ primaryColor: 'not-a-color' });
    expect(res.status).toBe(422);
  });

  it('يرفض معرّف الموقع الجغرافي غير الصالح بدلاً من تحويله إلى قيمة فارغة', async () => {
    const res = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ countryId: 'not-an-id' });

    expect(res.status).toBe(422);
  });

  it('يحفظ الإعدادات الجديدة بقيم افتراضية آمنة ويحافظ على مزود الخدمة الحالي', async () => {
    const update = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        notificationSettings: {
          whatsapp: {
            enabled: true,
            provider: 'twilio',
            phoneNumberId: 'twilio-sender-id',
          },
        },
      });

    expect(update.status).toBe(200);
    expect(update.body.data.notificationSettings.whatsapp).toMatchObject({
      enabled: true,
      provider: 'twilio',
      phoneNumberId: 'twilio-sender-id',
      sendReference: true,
      sendPin: true,
      sendTrackingUrl: false,
      notifyOnStatusChange: false,
      notifyOnResolved: false,
      notifyOnClosed: false,
    });

    const read = await request(app)
      .get('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(read.status).toBe(200);
    expect(read.body.data.notificationSettings.whatsapp.notifyOnClosed).toBe(false);
  });

  it('يحفظ كل خيارات Phase 1 ويحافظ على إعدادات الإشعارات غير المرتبطة', async () => {
    const update = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        notificationSettings: {
          unrelatedChannel: { enabled: true, name: 'preserve-me' },
          whatsapp: {
            provider: 'custom',
            sendTrackingUrl: true,
            notifyOnStatusChange: true,
            notifyOnResolved: true,
            notifyOnClosed: true,
          },
        },
      });

    expect(update.status).toBe(200);
    expect(update.body.data.notificationSettings).toMatchObject({
      unrelatedChannel: { enabled: true, name: 'preserve-me' },
      whatsapp: {
        provider: 'custom',
        sendTrackingUrl: true,
        notifyOnStatusChange: true,
        notifyOnResolved: true,
        notifyOnClosed: true,
      },
    });
  });

  it('يشفر credential جديداً ويعيده مقنعاً ويحافظ عليه عند إرسال القناع', async () => {
    const secret = 'phase-one-whatsapp-secret';
    const first = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ notificationSettings: { whatsapp: { apiKey: secret, provider: 'meta' } } });

    expect(first.status).toBe(200);
    expect(first.body.data.notificationSettings.whatsapp.apiKey).toBe('********');
    expect(JSON.stringify(first.body)).not.toContain(secret);

    const storedBeforeMask = await prisma.organizations.findUnique({
      where: { id: organization.id },
      select: { notification_settings: true },
    });
    const encryptedBeforeMask = storedBeforeMask.notification_settings.whatsapp.apiKey;
    expect(isEncryptedSecretFormat(encryptedBeforeMask)).toBe(true);
    expect(decryptSecret(encryptedBeforeMask, resolveEncryptionKey(testEncryptionKey))).toBe(secret);

    for (const submittedMask of ['********', '  ********  ']) {
      const masked = await request(app)
        .put('/api/organization')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ notificationSettings: { whatsapp: { apiKey: submittedMask, sendTrackingUrl: false } } });

      expect(masked.status).toBe(200);
      expect(masked.body.data.notificationSettings.whatsapp.apiKey).toBe('********');
      const storedAfterMask = await prisma.organizations.findUnique({
        where: { id: organization.id },
        select: { notification_settings: true },
      });
      expect(storedAfterMask.notification_settings.whatsapp.apiKey).toBe(encryptedBeforeMask);
    }
  });

  it('يحافظ على credential عند حذف apiKey من الطلب، ويدعم الإزالة الصريحة فقط', async () => {
    const secret = 'credential-preserved-until-explicit-removal';
    const saved = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ notificationSettings: { whatsapp: { apiKey: secret, provider: 'custom' } } });
    expect(saved.status).toBe(200);

    const beforeOmittedUpdate = await prisma.organizations.findUnique({
      where: { id: organization.id },
      select: { notification_settings: true },
    });
    const omitted = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ notificationSettings: { whatsapp: { sendTrackingUrl: true } } });
    expect(omitted.status).toBe(200);

    const afterOmittedUpdate = await prisma.organizations.findUnique({
      where: { id: organization.id },
      select: { notification_settings: true },
    });
    expect(afterOmittedUpdate.notification_settings.whatsapp.apiKey)
      .toBe(beforeOmittedUpdate.notification_settings.whatsapp.apiKey);

    const removed = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ notificationSettings: { whatsapp: { removeApiKey: true } } });
    expect(removed.status).toBe(200);
    expect(removed.body.data.notificationSettings.whatsapp).not.toHaveProperty('apiKey');

    const afterRemoval = await prisma.organizations.findUnique({
      where: { id: organization.id },
      select: { notification_settings: true },
    });
    expect(afterRemoval.notification_settings.whatsapp).not.toHaveProperty('apiKey');
    expect(afterRemoval.notification_settings.whatsapp).not.toHaveProperty('removeApiKey');
  });

  it('لا يخزن القناع كـ credential عند عدم وجود credential سابق', async () => {
    await prisma.organizations.update({
      where: { id: organization.id },
      data: { notification_settings: { whatsapp: { enabled: true, provider: 'meta' } } },
    });

    const masked = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ notificationSettings: { whatsapp: { apiKey: '  ********  ' } } });
    expect(masked.status).toBe(200);

    const stored = await prisma.organizations.findUnique({
      where: { id: organization.id },
      select: { notification_settings: true },
    });
    expect(stored.notification_settings.whatsapp).not.toHaveProperty('apiKey');
  });

  it('يقبل حدود credential والمعرّف ويرفض القيمة التي تتجاوزها', async () => {
    const atLimit = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        notificationSettings: {
          whatsapp: {
            apiKey: 'a'.repeat(WHATSAPP_API_KEY_MAX_LENGTH),
            phoneNumberId: 'p'.repeat(WHATSAPP_PHONE_NUMBER_ID_MAX_LENGTH),
          },
        },
      });
    expect(atLimit.status).toBe(200);

    const apiKeyTooLong = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ notificationSettings: { whatsapp: { apiKey: 'a'.repeat(WHATSAPP_API_KEY_MAX_LENGTH + 1) } } });
    expect(apiKeyTooLong.status).toBe(422);

    const phoneNumberIdTooLong = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ notificationSettings: { whatsapp: { phoneNumberId: 'p'.repeat(WHATSAPP_PHONE_NUMBER_ID_MAX_LENGTH + 1) } } });
    expect(phoneNumberIdTooLong.status).toBe(422);
  });

  it('يرقّي credential plaintext قديمًا عند حفظ إعدادات المؤسسة دون إعادة كتابة جماعية', async () => {
    const legacySecret = 'legacy-plaintext-whatsapp-secret';
    await prisma.organizations.update({
      where: { id: organization.id },
      data: {
        notification_settings: {
          whatsapp: { enabled: true, provider: 'custom', apiKey: legacySecret },
          unrelatedChannel: { enabled: true },
        },
      },
    });

    const read = await request(app)
      .get('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(read.status).toBe(200);
    expect(read.body.data.notificationSettings.whatsapp.apiKey).toBe('********');
    expect(JSON.stringify(read.body)).not.toContain(legacySecret);

    const update = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ notificationSettings: { whatsapp: { apiKey: '********', sendTrackingUrl: true } } });
    expect(update.status).toBe(200);

    const stored = await prisma.organizations.findUnique({
      where: { id: organization.id },
      select: { notification_settings: true },
    });
    const migratedSecret = stored.notification_settings.whatsapp.apiKey;
    expect(isEncryptedSecretFormat(migratedSecret)).toBe(true);
    expect(decryptSecret(migratedSecret, resolveEncryptionKey(testEncryptionKey))).toBe(legacySecret);
    expect(stored.notification_settings.unrelatedChannel).toEqual({ enabled: true });
  });

  it('لا يستبدل credential plaintext قديمًا إذا كان مفتاح التشفير غير مضبوط', async () => {
    const legacySecret = 'legacy-secret-without-key';
    await prisma.organizations.update({
      where: { id: organization.id },
      data: { notification_settings: { whatsapp: { enabled: true, provider: 'custom', apiKey: legacySecret } } },
    });

    delete process.env.SETTINGS_ENCRYPTION_KEY;
    const update = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ notificationSettings: { whatsapp: { apiKey: '********' } } });
    process.env.SETTINGS_ENCRYPTION_KEY = testEncryptionKey;

    expect(update.status).toBe(500);
    const stored = await prisma.organizations.findUnique({
      where: { id: organization.id },
      select: { notification_settings: true },
    });
    expect(stored.notification_settings.whatsapp.apiKey).toBe(legacySecret);
  });

  it('يرفض أنواع إعدادات WhatsApp غير الصالحة', async () => {
    const res = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        notificationSettings: {
          whatsapp: {
            notifyOnClosed: 'yes',
            provider: 'unsupported',
          },
        },
      });

    expect(res.status).toBe(422);

    const invalidRemoval = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ notificationSettings: { whatsapp: { removeApiKey: 'yes' } } });
    expect(invalidRemoval.status).toBe(422);

    const conflictingRemoval = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ notificationSettings: { whatsapp: { removeApiKey: true, apiKey: 'new-secret' } } });
    expect(conflictingRemoval.status).toBe(422);
  });

  it('يمنع مستخدم مؤسسة أخرى من انتحال سياق المؤسسة أو تعديل إعداداتها', async () => {
    const before = await prisma.organizations.findUnique({
      where: { id: organization.id },
      select: { notification_settings: true },
    });

    const spoofed = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${foreignAdminToken}`)
      .set('X-Organization-Id', String(organization.id))
      .send({ notificationSettings: { whatsapp: { sendTrackingUrl: true } } });
    expect(spoofed.status).toBe(403);

    const own = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${foreignAdminToken}`)
      .send({ notificationSettings: { whatsapp: { sendTrackingUrl: true } } });
    expect(own.status).toBe(200);

    const organizationA = await prisma.organizations.findUnique({
      where: { id: organization.id },
      select: { notification_settings: true },
    });
    expect(organizationA.notification_settings).toEqual(before.notification_settings);
  });
});

describe('Organizational Structure API (flexible hierarchy)', () => {
  let adminToken;
  let branchTypeId;
  let departmentTypeId;

  beforeAll(async () => {
    const organization = await createOrganization({ legalName: 'مؤسسة الهيكل التنظيمي', slug: 'test-org-structure' });

    const { user } = await createUserWithRole(
      {
        fullName: 'مدير الهيكل',
        email: 'structure.admin@cfms.local',
        roleCode: 'admin',
        organizationId: organization.id,
      },
      'Password123'
    );

    const res = await request(app).post('/api/auth/login').send({ email: user.email, password: 'Password123' });
    adminToken = res.body.data.token;
  });

  it('ينشئ نوع وحدة تنظيمية من المستوى الأول (فرع/قطاع)', async () => {
    const res = await request(app)
      .post('/api/org-structure/unit-types')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ code: 'branch_sector', nameAr: 'فرع / قطاع', hierarchyLevel: 1 });

    expect(res.status).toBe(201);
    branchTypeId = res.body.data.id;
  });

  it('ينشئ نوع وحدة تنظيمية من المستوى الثاني (قسم) يشترط أباً من نوع الفرع', async () => {
    const res = await request(app)
      .post('/api/org-structure/unit-types')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ code: 'department', nameAr: 'قسم', hierarchyLevel: 2, allowedParentTypeId: branchTypeId });

    expect(res.status).toBe(201);
    departmentTypeId = res.body.data.id;
  });
});

describe('Organization Hierarchy Nodes API (Unified organizations table)', () => {
  let orgA;
  let orgB;
  let adminTokenA;
  let adminTokenB;
  let unitTypeA;
  let unitTypeB;
  let rootNodeA;
  let childNodeA;
  let grandChildNodeA;
  let alternateCountry;
  let alternateGovernorate;
  let alternateDistrict;

  beforeAll(async () => {
    orgA = await createOrganization({ legalName: 'مؤسسة (أ) للربط الهيكلي', slug: `org-nodes-a-${Date.now()}` });
    orgB = await createOrganization({ legalName: 'مؤسسة (ب) المستقلة', slug: `org-nodes-b-${Date.now()}` });

    const { user: userA } = await createUserWithRole(
      { fullName: 'مدير أ', email: `admin.nodes.a.${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: orgA.id },
      'Password123'
    );
    const { user: userB } = await createUserWithRole(
      { fullName: 'مدير ب', email: `admin.nodes.b.${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: orgB.id },
      'Password123'
    );

    const resA = await request(app).post('/api/auth/login').send({ email: userA.email, password: 'Password123' });
    adminTokenA = resA.body.data.token;

    const resB = await request(app).post('/api/auth/login').send({ email: userB.email, password: 'Password123' });
    adminTokenB = resB.body.data.token;

    const typeResA = await request(app)
      .post('/api/org-structure/unit-types')
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ code: `type_a_${Date.now()}`, nameAr: 'فرع هرمي', hierarchyLevel: 1 });
    unitTypeA = typeResA.body.data.id;

    const typeResB = await request(app)
      .post('/api/org-structure/unit-types')
      .set('Authorization', `Bearer ${adminTokenB}`)
      .send({ code: `type_b_${Date.now()}`, nameAr: 'فرع ب', hierarchyLevel: 1 });
    unitTypeB = typeResB.body.data.id;

    alternateCountry = await prisma.countries.create({
      data: {
        iso2: `Z${String(Date.now()).slice(-1)}`,
        name_ar: 'دولة اختبارية',
        name_en: 'Test Country',
        create_date: new Date(),
        write_date: new Date(),
      },
    });
    alternateGovernorate = await prisma.governorates.create({
      data: {
        name_ar: 'محافظة اختبارية',
        name_en: `Test Governorate ${Date.now()}`,
        country_id: alternateCountry.id,
        create_date: new Date(),
        write_date: new Date(),
      },
    });
    alternateDistrict = await prisma.districts.create({
      data: {
        name_ar: 'مديرية اختبارية',
        name_en: `Test District ${Date.now()}`,
        governorate_id: alternateGovernorate.id,
        create_date: new Date(),
        write_date: new Date(),
      },
    });
  });

  it('يرفض إنشاء عقدة بنوع وحدة غير صالح بالنسبة للمؤسسة', async () => {
    const res = await request(app)
      .post('/api/organization/nodes')
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ name: 'فرع باطل', orgUnitTypeId: 99999 });

    expect(res.status).toBe(422);
  });

  it('ينشئ عقدة جذرية جديدة تحت المؤسسة بنجاح', async () => {
    const res = await request(app)
      .post('/api/organization/nodes')
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ name: 'المقر الرئيسي - صنعاء', orgUnitTypeId: unitTypeA });

    expect(res.status).toBe(201);
    expect(res.body.data.name).toBe('المقر الرئيسي - صنعاء');
    expect(res.body.data.rootOrganizationId).toBe(orgA.id);
    rootNodeA = res.body.data;
  });

  it('ينشئ عقدة بقيم جغرافية مترابطة ويرجع المعرفات الرقمية', async () => {
    const country = await prisma.countries.findFirst({ where: { iso2: 'YE' } });
    const governorate = await prisma.governorates.findFirst({ where: { name_en: 'Ibb' } });
    const district = await prisma.districts.findFirst({ where: { name_en: 'Yarim' } });

    const res = await request(app)
      .post('/api/organization/nodes')
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ name: 'وحدة بموقع صحيح', orgUnitTypeId: unitTypeA, countryId: country.id, governorateId: governorate.id, districtId: district.id });

    expect(res.status).toBe(201);
    expect(res.body.data.countryId).toBe(country.id);
    expect(res.body.data.governorateId).toBe(governorate.id);
    expect(res.body.data.districtId).toBe(district.id);
  });

  it('يرفض محافظة لا تنتمي إلى الدولة المحددة', async () => {
    const country = await prisma.countries.findFirst({ where: { iso2: 'YE' } });

    const res = await request(app)
      .post('/api/organization/nodes')
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ name: 'موقع غير متسق', orgUnitTypeId: unitTypeA, countryId: country.id, governorateId: alternateGovernorate.id });

    expect(res.status).toBe(422);
    expect(res.body.message).toContain('لا تنتمي');
  });

  it('يرفض مديرية لا تنتمي إلى المحافظة المحددة', async () => {
    const country = await prisma.countries.findFirst({ where: { iso2: 'YE' } });
    const governorate = await prisma.governorates.findFirst({ where: { name_en: 'Ibb' } });

    const res = await request(app)
      .post('/api/organization/nodes')
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ name: 'مديرية غير متسقة', orgUnitTypeId: unitTypeA, countryId: country.id, governorateId: governorate.id, districtId: alternateDistrict.id });

    expect(res.status).toBe(422);
    expect(res.body.message).toContain('لا تنتمي');
  });

  it('ينشئ عقدة فرعية تابعة للفرع الرئيسي بنجاح', async () => {
    const res = await request(app)
      .post('/api/organization/nodes')
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ name: 'إدارة الشؤون المالية', orgUnitTypeId: unitTypeA, parentId: rootNodeA.id });

    expect(res.status).toBe(201);
    expect(res.body.data.parentId).toBe(rootNodeA.id);
    childNodeA = res.body.data;
  });

  it('ينشئ عقدة من المستوى الثالث (حفيد)', async () => {
    const res = await request(app)
      .post('/api/organization/nodes')
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ name: 'قسم المحاسبة', orgUnitTypeId: unitTypeA, parentId: childNodeA.id });

    expect(res.status).toBe(201);
    expect(res.body.data.parentId).toBe(childNodeA.id);
    grandChildNodeA = res.body.data;
  });

  it('يجلب قائمة جميع العقد الهيكلية الخاصة بالمؤسسة فقط (Tenant Isolation)', async () => {
    const resA = await request(app)
      .get('/api/organization/nodes')
      .set('Authorization', `Bearer ${adminTokenA}`);

    expect(resA.status).toBe(200);
    const nodeIdsA = resA.body.data.map((n) => n.id);
    expect(nodeIdsA).toContain(rootNodeA.id);
    expect(nodeIdsA).toContain(childNodeA.id);
    expect(nodeIdsA).toContain(grandChildNodeA.id);

    const resB = await request(app)
      .get('/api/organization/nodes')
      .set('Authorization', `Bearer ${adminTokenB}`);

    expect(resB.status).toBe(200);
    const nodeIdsB = resB.body.data.map((n) => n.id);
    expect(nodeIdsB).not.toContain(rootNodeA.id);
    expect(nodeIdsB).not.toContain(childNodeA.id);
  });

  it('يرفض تعيين أب ينتمي لمؤسسة أخرى (Reject cross-tenant parent)', async () => {
    const res = await request(app)
      .post('/api/organization/nodes')
      .set('Authorization', `Bearer ${adminTokenB}`)
      .send({ name: 'فرع متسلل', orgUnitTypeId: unitTypeB, parentId: rootNodeA.id });

    expect(res.status).toBe(422);
  });

  it('يرفض إنشاء عقدة بنوع وحدة تابع لمؤسسة أخرى (Reject cross-tenant unit type on create)', async () => {
    const res = await request(app)
      .post('/api/organization/nodes')
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ name: 'فرع بنوع مؤسسة أخرى', orgUnitTypeId: unitTypeB });

    expect(res.status).toBe(422);
    expect(res.body.message).toContain('نوع الوحدة التنظيمية');

    const leaked = await prisma.organizations.findFirst({
      where: { legal_name: 'فرع بنوع مؤسسة أخرى' },
      select: { id: true, org_unit_type_id: true },
    });
    expect(leaked).toBeNull();
  });

  it('ينشئ عقدة بنوع وحدة نشط تابع للمؤسسة نفسها (Own active type on create)', async () => {
    const res = await request(app)
      .post('/api/organization/nodes')
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ name: 'فرع بنوع مؤسستي', orgUnitTypeId: unitTypeA });

    expect(res.status).toBe(201);
    expect(res.body.data.orgUnitTypeId).toBe(unitTypeA);
    expect(res.body.data.rootOrganizationId).toBe(orgA.id);
    expect(res.body.data.parentId).toBe(orgA.id);
  });

  it('يرفض تغيير نوع عقدة موجودة إلى نوع تابع لمؤسسة أخرى ويحافظ على نوعها (Reject cross-tenant unit type on update)', async () => {
    const res = await request(app)
      .put(`/api/organization/nodes/${childNodeA.id}`)
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ orgUnitTypeId: unitTypeB });

    expect(res.status).toBe(422);
    expect(res.body.message).toContain('نوع الوحدة التنظيمية');

    const unchanged = await prisma.organizations.findUnique({
      where: { id: childNodeA.id },
      select: { org_unit_type_id: true },
    });
    expect(unchanged.org_unit_type_id).toBe(unitTypeA);
  });

  it('يحدّث نوع العقدة إلى نوع نشط تابع للمؤسسة نفسها (Own active type on update)', async () => {
    const secondTypeRes = await request(app)
      .post('/api/org-structure/unit-types')
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ code: `type_a2_${Date.now()}`, nameAr: 'إدارة داخلية', hierarchyLevel: 1 });
    expect(secondTypeRes.status).toBe(201);
    const secondOwnTypeId = secondTypeRes.body.data.id;

    const res = await request(app)
      .put(`/api/organization/nodes/${childNodeA.id}`)
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ orgUnitTypeId: secondOwnTypeId });

    expect(res.status).toBe(200);
    expect(res.body.data.orgUnitTypeId).toBe(secondOwnTypeId);
  });

  it('يحمي المؤسسة الجذرية من التعطيل عبر مسار العقد التنظيمية', async () => {
    const deactivateRes = await request(app)
      .patch(`/api/organization/nodes/${orgA.id}/deactivate`)
      .set('Authorization', `Bearer ${adminTokenA}`);
    expect(deactivateRes.status).toBe(400);

    const updateRes = await request(app)
      .put(`/api/organization/nodes/${orgA.id}`)
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ isActive: false });
    expect(updateRes.status).toBe(400);
  });

  it('يرفض تعيين العقدة كأب لنفسها عند التحديث (Reject self-parent)', async () => {
    const res = await request(app)
      .put(`/api/organization/nodes/${childNodeA.id}`)
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ parentId: childNodeA.id });

    expect(res.status).toBe(422);
    expect(res.body.message).toContain('نفسها');
  });

  it('يرفض تعيين عقدة تابعة كأم للوحدة الحالية لمنع الحلقات (Reject descendant-parent cycle)', async () => {
    const res = await request(app)
      .put(`/api/organization/nodes/${rootNodeA.id}`)
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({ parentId: grandChildNodeA.id });

    expect(res.status).toBe(422);
  });

  it('يحدث بيانات العقدة بنجاح (Update node)', async () => {
    const res = await request(app)
      .put(`/api/organization/nodes/${childNodeA.id}`)
      .set('Authorization', `Bearer ${adminTokenA}`)
      .send({
        name: 'إدارة الشؤون المالية والإدارية',
        code: 'FIN-ADM',
        countryId: (await prisma.countries.findFirst({ where: { iso2: 'YE' } })).id,
        governorateId: (await prisma.governorates.findFirst({ where: { name_en: 'Ibb' } })).id,
        districtId: (await prisma.districts.findFirst({ where: { name_en: 'Yarim' } })).id,
      });

    expect(res.status).toBe(200);
    expect(res.body.data.name).toBe('إدارة الشؤون المالية والإدارية');
    expect(res.body.data.code).toBe('FIN-ADM');
    expect(res.body.data.districtId).not.toBeNull();
  });

  it('يعطل العقدة بنجاح (Deactivate node)', async () => {
    const res = await request(app)
      .patch(`/api/organization/nodes/${grandChildNodeA.id}/deactivate`)
      .set('Authorization', `Bearer ${adminTokenA}`);

    expect(res.status).toBe(200);
    expect(res.body.data.isActive).toBe(false);
    expect(res.body.data.deletedAt).not.toBeNull();
  });

  it('يفعّل عقدة معطّلة بنجاح (Deactivate then activate success)', async () => {
    const res = await request(app)
      .patch(`/api/organization/nodes/${grandChildNodeA.id}/activate`)
      .set('Authorization', `Bearer ${adminTokenA}`);

    expect(res.status).toBe(200);
    expect(res.body.data.isActive).toBe(true);
    expect(res.body.data.deletedAt).toBeNull();
  });

  it('يرفض تفعيل عقدة نشطة بالفعل (Already active activation → 400)', async () => {
    const res = await request(app)
      .patch(`/api/organization/nodes/${childNodeA.id}/activate`)
      .set('Authorization', `Bearer ${adminTokenA}`);

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('مفعّلة');
  });

  it('يرفض تفعيل عقدة تابعة لمؤسسة أخرى (Cross-tenant activation → 404)', async () => {
    const res = await request(app)
      .patch(`/api/organization/nodes/${childNodeA.id}/activate`)
      .set('Authorization', `Bearer ${adminTokenB}`);

    expect(res.status).toBe(404);
  });

  it('يرفض تفعيل العقدة الجذرية للمؤسسة (Root activation → 400)', async () => {
    const res = await request(app)
      .patch(`/api/organization/nodes/${orgA.id}/activate`)
      .set('Authorization', `Bearer ${adminTokenA}`);

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('الجذرية');
  });
});
