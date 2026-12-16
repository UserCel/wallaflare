export {};

declare global {
  interface Window {
    IS_CAPACITOR_APP?: boolean;
    WF_BUILD_VERSION?: string;
    WF_NATIVE_VERSION?: string;
    WF_HAS_READ_TOKEN?: boolean;
    Capacitor?: {
      Plugins?: Record<string, any>;
      isNativePlatform?: () => boolean;
      App?: any;
    };
    AndroidNative?: Record<string, any>;
    [key: string]: any;
  }
}
