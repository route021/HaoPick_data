import {readdir, readFile, stat} from 'node:fs/promises';
import {resolve, join, extname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';

const DEFAULT_URL = 'https://xjsdwbvemaxcyiurrepm.supabase.co';
export const isVisiblePath = path => path.split('/').every(part => part && !part.startsWith('.'));
export function validateFiles(files) {
  const visible = files.filter(file => isVisiblePath(file.path));
  for (const required of ['places.json', 'magazines.json', 'shorts.json']) {
    if (!visible.some(file => file.path === required)) throw Error(`필수 파일 없음: ${required}`);
  }
  for (const file of visible) {
    if (file.path === '_manifest.json') throw Error('_manifest.json은 동기화 전용 경로입니다. 원본 폴더에서 제거해 주세요.');
    if (file.size > 50 * 1024 * 1024) throw Error(`50MB 초과: ${file.path}`);
    if (extname(file.path).toLowerCase() === '.json') {
      try { JSON.parse(file.data.toString('utf8')); } catch { throw Error(`JSON 손상: ${file.path}`); }
    }
  }
  return visible;
}
export function planUploads(files, previous = {}) {
  const visible = validateFiles(files);
  const manifest = Object.fromEntries(visible.map(file => [file.path, createHash('sha256').update(file.data).digest('hex')]));
  const changed = visible.filter(file => previous[file.path] !== manifest[file.path]);
  changed.sort((a, b) => Number(extname(a.path).toLowerCase() === '.json') - Number(extname(b.path).toLowerCase() === '.json') || a.path.localeCompare(b.path));
  const data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  return {manifest, uploads: [...changed, {path: '_manifest.json', data, size: data.length}]};
}
export async function collectFiles(directory) {
  const root = resolve(directory);
  if (!(await stat(root)).isDirectory()) throw Error('public 경로가 폴더가 아닙니다.');
  const files = [];
  async function walk(relative = '') {
    for (const entry of await readdir(join(root, relative), {withFileTypes: true})) {
      if (entry.name.startsWith('.')) continue;
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw Error(`심볼릭 링크는 지원하지 않습니다: ${path}`);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        const size = (await stat(join(root, path))).size;
        if (size > 50 * 1024 * 1024) throw Error(`50MB 초과: ${path}`);
        files.push({path, size, data: await readFile(join(root, path))});
      }
    }
  }
  await walk();
  return validateFiles(files);
}
export function contentType(path) {
  return ({'.json':'application/json', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.png':'image/png', '.webp':'image/webp', '.gif':'image/gif', '.svg':'image/svg+xml', '.avif':'image/avif', '.ico':'image/x-icon', '.mp4':'video/mp4', '.webm':'video/webm', '.pdf':'application/pdf', '.txt':'text/plain', '.html':'text/html', '.css':'text/css', '.js':'text/javascript', '.woff2':'font/woff2'})[extname(path).toLowerCase()] || 'application/octet-stream';
}
export function redactSecrets(value) {
  return String(value)
    .replace(/sb_(?:secret|publishable)_[A-Za-z0-9_.=-]+/g, '[REDACTED]')
    .replace(/eyJ[A-Za-z0-9_.=-]{20,}/g, '[REDACTED]')
    .replace(/("(?:api_key|access_token|service_role)"\s*:\s*")[^"]*/g, '$1[REDACTED]');
}
const KEY_HELP = 'Supabase CLI 로그인·프로젝트 접근 권한을 확인하거나, SUPABASE_SERVICE_ROLE_KEY를 안전하게 환경변수로 설정한 뒤 npm run publish:content -- <public 폴더>를 실행해 주세요. 키를 명령문·로그·파일에 기록하지 마세요. zsh 예: read -rs "SUPABASE_SERVICE_ROLE_KEY?키 입력: "; export SUPABASE_SERVICE_ROLE_KEY (실행 후 unset SUPABASE_SERVICE_ROLE_KEY).';
export function lookupKey(ref, runCLI) {
  let result;
  console.log('Supabase 키 조회 중(최대 3분)…');
  try {
    result = runCLI('npx', ['--yes','supabase','projects','api-keys','--project-ref',ref,'-o','json'], {
      stdio:'pipe', shell:false, encoding:'utf8', timeout:180_000,
    });
  } catch (error) {
    throw Error(`CLI 키 조회 실행 실패: ${redactSecrets(error.message)}. ${KEY_HELP}`);
  }
  if (result.error || result.status !== 0) {
    const detail = redactSecrets([result.stderr, result.stdout, result.error?.message].filter(Boolean).join('\n')).trim().split('\n').slice(-3).join(' ');
    throw Error(`CLI 키 조회 실패${detail ? ` (${detail})` : ''}. ${KEY_HELP}`);
  }
  let keys;
  // JSON parse errors may quote the secret-bearing response: never propagate them.
  try { keys = JSON.parse(result.stdout); } catch { throw Error(`CLI 키 조회 응답이 올바른 JSON이 아닙니다. ${KEY_HELP}`); }
  const key = Array.isArray(keys) && keys.find(item => item && (item.name === 'service_role' || item.type === 'secret') && typeof item.api_key === 'string' && item.api_key.trim())?.api_key;
  if (!key) throw Error(`CLI 응답에 사용 가능한 service_role 또는 secret 키가 없습니다. ${KEY_HELP}`);
  return key.trim();
}
export async function checkProject(base, readProjectRef) {
  let url;
  try { url = new URL(base); } catch { throw Error('SUPABASE_URL이 올바른 프로젝트 URL이 아닙니다.'); }
  const match = url.hostname.match(/^([a-z0-9-]+)\.supabase\.co$/);
  if (!match || url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) {
    throw Error('SUPABASE_URL은 https://<project-ref>.supabase.co 형식이어야 합니다.');
  }
  let linked;
  try { linked = await readProjectRef(); } catch (error) {
    if (error.code !== 'ENOENT') throw Error('supabase/.temp/project-ref를 읽지 못했습니다. 업로드를 중단합니다.');
  }
  if (linked !== undefined && linked.trim() !== match[1]) throw Error('프로젝트 ref 불일치: SUPABASE_URL과 supabase/.temp/project-ref를 확인해 주세요.');
  return match[1];
}
const RETRY_STATUSES = new Set([408, 429, 502, 503, 504]);
const RETRY_DELAYS = [500, 1500];
const BUCKET_HELP = 'content 공개 버킷이 없습니다. Supabase 대시보드 Storage에서 content 버킷을 만들고(Public 켜기, 파일 제한 50MB 이상) 다시 실행해 주세요. 자세한 방법은 supabase/README.md에 있습니다.';
export async function publishContent(args = process.argv.slice(2), env = process.env, {fetch = globalThis.fetch, spawnSync: runCLI = spawnSync, readProjectRef = () => readFile(resolve("supabase/.temp/project-ref"), "utf8"), sleep = ms => new Promise(done => setTimeout(done, ms))} = {}) {
  const paths = args.filter(arg => arg !== '--dry-run');
  if (paths.length > 1 || paths.some(arg => arg.startsWith('--'))) throw Error('사용법: npm run publish:content -- <public 폴더> [--dry-run]');
  const envKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!args.includes('--dry-run') && !envKey && env.GITHUB_ACTIONS === 'true') throw Error('GitHub Actions Secret SUPABASE_SERVICE_ROLE_KEY가 비어 있습니다. 데이터 저장소 Settings → Secrets and variables → Actions에서 등록해 주세요.');
  const directory = paths[0] || env.HAOPICK_DATA_PUBLIC_DIR;
  if (!directory) throw Error('public 폴더 경로 또는 HAOPICK_DATA_PUBLIC_DIR을 지정해 주세요.');
  // Read and validate the whole snapshot before any network writes.
  let files;
  try { files = await collectFiles(directory); } catch (error) {
    throw Error(error.code === 'ENOENT' ? 'public 폴더 또는 파일이 없습니다.' : error.message);
  }
  const base = (env.SUPABASE_URL || DEFAULT_URL).replace(/\/+$/, '');
  const ref = await checkProject(base, readProjectRef);
  let previous = {};
  // 'missing' = 처음 올리는 경우(404), 'ok' = 정상 manifest, 'unreadable' = 통신 장애·손상 등 원격 상태를 모르는 경우.
  let manifestState = 'unreadable';
  try {
    const response = await fetch(`${base}/storage/v1/object/public/content/_manifest.json`, {cache:'no-store', signal:AbortSignal.timeout(30_000)});
    if (response.status === 404) { manifestState = 'missing'; throw Error(); }
    if (!response.ok) throw Error();
    const value = await response.json();
    if (!value || Array.isArray(value) || typeof value !== 'object' || !Object.values(value).every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))) throw Error();
    previous = value;
    manifestState = 'ok';
  } catch { console.warn('기존 manifest를 읽지 못해 전체 파일을 업로드 대상으로 검사합니다.'); }
  const {uploads} = planUploads(files, previous);
  console.log(`검사 통과: ${files.length}개 / 업로드 예정: ${uploads.length}개 (manifest 포함), ${uploads.reduce((sum, file) => sum + file.size, 0)}바이트`);
  for (const file of uploads) console.log(redactSecrets(`${file.path} (${file.size}바이트)`));
  if (args.includes('--dry-run')) { console.log('dry-run 완료: 업로드하지 않았습니다.'); return; }
  const key = envKey || lookupKey(ref, runCLI);
  const hide = text => redactSecrets(text).replaceAll(key, '[REDACTED]');
  async function upload(file) {
    const cacheControl = extname(file.path).toLowerCase() === '.json' ? 'max-age=60' : 'max-age=3600';
    // sb_secret_ 같은 새 형식 키는 JWT가 아니라 Authorization 헤더로 보내면 거절된다. 옛 JWT 키만 함께 보낸다.
    const headers = {apikey:key, 'x-upsert':'true', 'Content-Type':contentType(file.path), 'cache-control':cacheControl};
    if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        response = await fetch(`${base}/storage/v1/object/content/${file.path.split('/').map(encodeURIComponent).join('/')}`, {
          method:'POST', headers,
          body:file.data, signal:AbortSignal.timeout(60_000), redirect:'error',
        });
      } catch {
        if (attempt < RETRY_DELAYS.length) { await sleep(RETRY_DELAYS[attempt]); continue; }
        throw Error(`업로드 연결 실패: ${hide(file.path)}`);
      }
      if (response.ok) return;
      if (RETRY_STATUSES.has(response.status) && attempt < RETRY_DELAYS.length) { await sleep(RETRY_DELAYS[attempt]); continue; }
      // 오류 본문은 로그에 남기지 않고, 버킷 없음 여부만 판별한다.
      let body = '';
      try { body = (await response.text()).slice(0, 500); } catch { /* ignore */ }
      if (response.status === 404 && /bucket not found|NoSuchBucket/i.test(body)) throw Error(BUCKET_HELP);
      throw Error(`업로드 실패: ${hide(file.path)} (HTTP ${response.status}) [진단] ${hide(body).replace(/\s+/g,' ').slice(0,300)}`);
    }
  }
  // 올리는 도중 멈춰도 다음 실행이 바뀐 파일을 다시 올리도록, 시작 전에 이번에 바뀔 파일을 manifest에서 빼 둔다.
  if (manifestState !== 'missing' && uploads.length > 1) {
    const changedPaths = new Set(uploads.map(file => file.path));
    const pending = manifestState === 'ok' ? Object.fromEntries(Object.entries(previous).filter(([path]) => !changedPaths.has(path))) : {};
    const data = Buffer.from(JSON.stringify(pending, null, 2) + '\n');
    await upload({path:'_manifest.json', data, size:data.length});
  }
  for (const file of uploads) await upload(file);
  console.log('콘텐츠 동기화 완료');
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  publishContent().catch(error => { console.error(`동기화 중단: ${redactSecrets(error.message)}`); process.exitCode = 1; });
}
