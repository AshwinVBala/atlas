/** @jsxImportSource react */
import { createContext, useCallback, use, useMemo, useState, type ReactNode } from "react";
import { readProductBrand } from "@/app/lib/desktop";
import type { ProductBrand } from "@openwork/types/product-brand";

export type ShellConfig = {
  appName: string;
  statusBar: boolean;
  sidebar: boolean;
  docsButton: boolean;
  feedbackButton: boolean;
  cloudSignin: boolean;
  welcomePage: boolean;
  starterCards: boolean;
  modelPicker: boolean;
  browser: boolean;
  addWorkspace: boolean;
  notifications: boolean;
};

export function defaultShellConfig(brand: ProductBrand = readProductBrand()): ShellConfig {
  return {
    appName: brand.appName,
    statusBar: true,
    sidebar: true,
    docsButton: !brand.branded,
    feedbackButton: !brand.branded,
    cloudSignin: true,
    welcomePage: true,
    starterCards: true,
    modelPicker: true,
    browser: true,
    addWorkspace: true,
    notifications: true,
  };
}

const STORAGE_KEY = "openwork.shell-config";

function readShellConfig(): ShellConfig {
  const defaults = defaultShellConfig();
  if (typeof window === "undefined") return defaults;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    return { ...defaults, ...parsed };
  } catch {
    return defaults;
  }
}

function writeShellConfig(config: ShellConfig): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
  }
}

type ShellConfigContextValue = {
  config: ShellConfig;
  update: (patch: Partial<ShellConfig>) => void;
  reset: () => void;
};

const ShellConfigContext = createContext<ShellConfigContextValue | undefined>(undefined);

export function ShellConfigProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<ShellConfig>(readShellConfig);

  const update = useCallback((patch: Partial<ShellConfig>) => {
    setConfig((prev) => {
      const next = { ...prev, ...patch };
      writeShellConfig(next);
      return next;
    });
  }, []);

  const reset = useCallback(() => {
    const defaults = defaultShellConfig();
    setConfig(defaults);
    writeShellConfig(defaults);
  }, []);

  const value = useMemo<ShellConfigContextValue>(
    () => ({ config, update, reset }),
    [config, update, reset],
  );

  return (
    <ShellConfigContext.Provider value={value}>
      {children}
    </ShellConfigContext.Provider>
  );
}

export function useShellConfig(): ShellConfigContextValue {
  const ctx = use(ShellConfigContext);
  if (!ctx) {
    throw new Error("useShellConfig must be used within a ShellConfigProvider");
  }
  return ctx;
}
