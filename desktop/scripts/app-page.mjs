// Le shell ouvre deux pages sur la même origine : la fenêtre principale et la
// fenêtre Réglages (masquée). CDP les liste dans un ordre quelconque.
export const isMainPage = (url, origin) => url.startsWith(origin) && new URL(url).pathname !== "/settings.html";
