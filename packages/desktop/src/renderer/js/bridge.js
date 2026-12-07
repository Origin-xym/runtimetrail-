const api = window.xunji;

export function bridge() {
  if (!api) throw new Error('Electron preload 未加载，请在桌面客户端内运行');
  return api;
}

export function hasBridge() {
  return Boolean(api);
}

export const bridgeApi = api;
