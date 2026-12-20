/// <reference types="vite/client" />

interface QuillbotDesktopBridge {
  isDesktop: boolean;
  pickFolder: (options?: { title?: string; defaultPath?: string }) => Promise<string | null>;
  revealInExplorer: (targetPath: string) => Promise<boolean>;
  openExternal: (url: string) => Promise<boolean>;
  getAppInfo: () => Promise<{
    version: string;
    isPackaged: boolean;
    platform: string;
    userDataDir: string;
  }>;
}

interface Window {
  quillbotDesktop?: QuillbotDesktopBridge;
}
