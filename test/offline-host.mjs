import net from 'node:net';
const local = host => /^(?:localhost|127(?:\.\d{1,3}){3}|\[?::1\]?|::ffff:127(?:\.\d{1,3}){3})$/i.test(String(host || 'localhost'));
const originalFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (/^https?:$/.test(url.protocol) && !local(url.hostname)) return Promise.reject(new Error('Offline guard acceptance blocked external networking'));
  if (process.env.DSH_TEST_BLOCK_LOCAL_SERVICES === '1' && ['18787', '8888', '9881', '7897'].includes(url.port)) return Promise.reject(new Error('Acceptance blocked personal local services'));
  return originalFetch(input, options);
};
const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const pipe = typeof first === 'object' ? first?.path : typeof first === 'string' && !/^\d+$/.test(first) ? first : null;
  if (pipe ? !/^\\\\\.\\pipe\\/i.test(pipe) : !local(typeof first === 'object' ? first?.host : typeof args[1] === 'string' ? args[1] : 'localhost')) throw new Error('Offline guard acceptance blocked external socket');
  const port = typeof first === 'object' ? first?.port : first;
  if (process.env.DSH_TEST_BLOCK_LOCAL_SERVICES === '1' && [18787, 8888, 9881, 7897].includes(Number(port))) throw new Error('Acceptance blocked personal local service');
  return originalConnect.apply(this, args);
};
