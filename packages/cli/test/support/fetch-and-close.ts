// A later timer mock can intercept clearTimeout when the socket closes, leaving the
// real keep-alive timer to run after Node has collected its HTTP parser.
export function fetchAndClose(url: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set('connection', 'close');
  return fetch(url, { ...init, headers });
}
