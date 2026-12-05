import http from 'node:http';
import { URL } from 'node:url';
import { handleRuntimeRoute } from './runtime-api.mjs';
import { handleFrontendSyncRoute } from './frontend-sync-api.mjs';
import { handleM31FileAccessRoute } from './m31-file-access-api.mjs';
import { handleRequirementCompletionRoute } from './requirement-completion-runtime.mjs';
import { handleKnowledgeRoute } from './knowledge-api.mjs';
import { checkRuntimeDbReady } from './runtime-db.mjs';
import { modelProviderConfigured } from './openai-responses-provider.mjs';
import { authorizeRuntimeRequest, assertRuntimeSecurityConfig, runtimeAuthRequired } from './runtime-security.mjs';
import { handleGithubOidcBridgeRoute } from './github-oidc-bridge.mjs';

const port = Number(process.env.PORT || 3000);
const data = {
  cities: [{ id: 'city-hz', name: '杭州市', code: '330100' }],
  hospitals: [{ id: 'hospital-1', cityId: 'city-hz', name: '浙江大学医学院附属第一医院' }],
  campuses: [{ id: 'campus-1', hospitalId: 'hospital-1', name: '本部院区' }],
  departments: [{ id: 'dept-1', campusId: 'campus-1', name: '内科', enabled: true, sort: 1 }, { id: 'dept-2', campusId: 'campus-1', name: '儿科', enabled: true, sort: 2 }],
  doctors: [{ id: 'doctor-1', departmentId: 'dept-1', name: '沈医生', title: '主任医师', specialty: '消化内科', hospital: '浙江大学医学院附属第一医院', enabled: true, sort: 1 }],
  slots: [{ id: 'slot-1', doctorId: 'doctor-1', date: '2099-01-01', time: '09:00', available: true }],
  registrations: []
};
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(body)); };
const readBody = async req => { if (req._runtimeParsedBody !== undefined) return req._runtimeParsedBody; let body = ''; for await (const chunk of req) body += chunk; req._runtimeParsedBody = body ? JSON.parse(body) : {}; return req._runtimeParsedBody; };
const route = async (req, res) => {
  if (req.method === 'OPTIONS') return json(res, 204, {});
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { status: 'ok', service: 'department-registration-backend' });
  if (req.method === 'GET' && url.pathname === '/ready') {
    const database = await checkRuntimeDbReady();
    const modelReady = modelProviderConfigured();
    let authReady = true;
    let authReason = null;
    try {
      assertRuntimeSecurityConfig();
    } catch (error) {
      authReady = false;
      authReason = error.code || 'RUNTIME_SECURITY_NOT_CONFIGURED';
    }
    const ready = database.ready && authReady;
    return json(res, ready ? 200 : 503, {
      status: ready ? (modelReady ? 'ready' : 'degraded') : 'not_ready',
      components: {
        database,
        runtimeAuth: {
          required: runtimeAuthRequired(),
          ready: authReady,
          ...(authReason ? { reason: authReason } : {})
        },
        modelProvider: { configured: modelReady, requiredForIngressReadiness: false },
        contextBridge: { mode: 'EPHEMERAL_MEMORY_ONLY', persisted: false }
      }
    });
  }
  if (await handleGithubOidcBridgeRoute(req, res, url, { json, readBody })) return;
  let runtimePrincipal=null;
  if (url.pathname.startsWith('/api/runtime/')) runtimePrincipal=await authorizeRuntimeRequest(req);
  if (await handleKnowledgeRoute(req, res, url, { json, readBody, principal:runtimePrincipal })) return;
  if (await handleRequirementCompletionRoute(req, res, url, { json, readBody, principal:runtimePrincipal })) return;
  if (await handleM31FileAccessRoute(req, res, url, { json, principal:runtimePrincipal })) return;
  if (await handleFrontendSyncRoute(req, res, url, { json, principal:runtimePrincipal })) return;
  if (await handleRuntimeRoute(req, res, url, { json, readBody, principal:runtimePrincipal })) return;
  if (req.method === 'GET' && url.pathname === '/api/cities') return json(res, 200, { data: data.cities });
  if (req.method === 'GET' && url.pathname === '/api/hospitals') { const cityId = url.searchParams.get('cityId'); return json(res, 200, { data: data.hospitals.filter(x => !cityId || x.cityId === cityId) }); }
  if (req.method === 'GET' && url.pathname === '/api/campuses') { const hospitalId = url.searchParams.get('hospitalId'); return json(res, 200, { data: data.campuses.filter(x => !hospitalId || x.hospitalId === hospitalId) }); }
  if (req.method === 'GET' && url.pathname === '/api/departments') { const campusId = url.searchParams.get('campusId'); return json(res, 200, { data: data.departments.filter(x => x.enabled && (!campusId || x.campusId === campusId)).sort((a,b) => a.sort-b.sort) }); }
  if (req.method === 'GET' && url.pathname === '/api/doctors') { const departmentId = url.searchParams.get('departmentId'); return json(res, 200, { data: data.doctors.filter(x => x.enabled && (!departmentId || x.departmentId === departmentId)).sort((a,b) => a.sort-b.sort) }); }
  if (req.method === 'POST' && url.pathname === '/api/doctors') {
    const body = await readBody(req); const department = data.departments.find(x => x.id === body.departmentId && x.enabled);
    if (!body.name || !body.title || !body.specialty || !department) return json(res, 400, { error: 'INVALID_DOCTOR' });
    const doctor = { id: `doctor-${data.doctors.length + 1}`, departmentId: body.departmentId, name: body.name, title: body.title, specialty: body.specialty, hospital: '浙江大学医学院附属第一医院', enabled: true, sort: data.doctors.filter(x => x.departmentId === body.departmentId).length + 1 };
    data.doctors.push(doctor); return json(res, 201, { data: doctor });
  }
  if (req.method === 'GET' && url.pathname === '/api/slots') { const doctorId = url.searchParams.get('doctorId'); return json(res, 200, { data: data.slots.filter(x => x.available && (!doctorId || x.doctorId === doctorId)) }); }
  if (req.method === 'POST' && url.pathname === '/api/registrations') {
    const body = await readBody(req); const slot = data.slots.find(x => x.id === body.slotId && x.available); if (!slot) return json(res, 409, { error: 'SLOT_UNAVAILABLE' });
    const doctor = data.doctors.find(x => x.id === slot.doctorId); if (!doctor || doctor.id !== body.doctorId) return json(res, 400, { error: 'DOCTOR_MISMATCH' });
    const registration = { id: `registration-${data.registrations.length + 1}`, doctorId: body.doctorId, slotId: body.slotId, status: 'CREATED' }; slot.available = false; data.registrations.push(registration); return json(res, 201, { data: registration });
  }
  return json(res, 404, { error: 'NOT_FOUND' });
};
export const server = http.createServer((req, res) => route(req, res).catch(error => json(
  res,
  error.statusCode || 400,
  {
    error: error.code || 'BAD_REQUEST',
    message: error.message,
    ...(error.details ? { details: error.details } : {}),
  }
)));
if (process.argv[1] && process.argv[1].endsWith('server.mjs')) server.listen(port, '0.0.0.0', () => console.log(`department-registration-backend listening on ${port}`));
