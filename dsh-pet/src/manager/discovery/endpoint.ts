/** Everything HTTP 仅接受无凭据的本机回环基地址，不进行 DNS 解析。 */
export function loopbackEndpoint(raw: string): string {
  const input = raw.trim() || 'http://127.0.0.1:8080';
  if (!/^https?:\/\/(?:127\.0\.0\.1|\[::1\]|localhost)(?::[0-9]{1,5})?\/?$/i.test(input))
    throw new TypeError('Everything HTTP 只允许本机回环基地址');
  const url = new URL(input);
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url.origin;
}
