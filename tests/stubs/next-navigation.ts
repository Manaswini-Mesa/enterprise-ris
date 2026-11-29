export function redirect(url: string): never {
  throw Object.assign(new Error(`REDIRECT:${url}`), { digest: `NEXT_REDIRECT;${url}` });
}
export function notFound(): never {
  throw new Error("NOT_FOUND");
}
