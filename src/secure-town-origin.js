export function secureTownOrigin(value) {
  const base = new URL(value);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
  const localDevelopment = base.protocol === 'http:' && loopback;
  if (base.username || base.password || base.pathname !== '/' || base.href.includes('?') || base.href.includes('#') || !(base.protocol === 'https:' || localDevelopment)) {
    throw Object.assign(new Error('town_secure_origin_required'), { code: 'town_secure_origin_required', fatal: true });
  }
  return base;
}
