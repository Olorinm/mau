import {startBuildVersionWatcher} from "./build-version";
declare const __MAU_BUILD_ID__: string;
import { applyTheme, watchSystemTheme, useThemePreference } from "./theme";
import {
  StrictMode,
  useEffect,
  useCallback,
  useMemo,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import {
  QueryClient,
  QueryClientProvider,
  useQueryClient,
} from "@tanstack/react-query";
import {
  ChatProvider,
  defaultLabels,
  type ChatTranslate,
} from "@olorinm/agent-ui";
import { ConfirmProvider, ToastProvider, useToast } from "@olorinm/agent-ui/app";
import { FrontendProvider } from "@olorinm/agent-ui/pages";
import "@olorinm/agent-ui/pages.css";
// The design-system tokens and components; after the frontend bundle so the shared surfaces use this version.
import "@olorinm/agent-ui/app.css";
import "./styles.css";
import "katex/dist/katex.min.css";
import "./process.css";
import { ApiError } from "./api/http";
import { recovery } from "./api/recovery";
import { App } from "./app";
import {
  dictionaries,
  I18n,
  useI18n,
  initialLanguage,
  saveLanguage,
  translator,
  type Language,
  type MessageKey,
} from "./i18n";

import { startRecorder } from "./telemetry";
import { install } from "./interaction-diagnostics";

import { installRelease } from "./roster-release";

import { installActivationGuard } from "./activation-click";

installActivationGuard();
installRelease();
startRecorder(__MAU_BUILD_ID__, install);

function DesktopNotices() {
  const { t, language } = useI18n();
  const { toast } = useToast();
  const client = useQueryClient();
  useEffect(() => {
    const missing = () => toast({ kind: "error", title: language === "zh-CN" ? "未找到文件或目录，请检查路径" : "File or folder not found. Check the path." });
    window.addEventListener("mau:path-missing", missing);
    return () => window.removeEventListener("mau:path-missing", missing);
  }, [toast, language]);
  useEffect(() => startBuildVersionWatcher(import.meta.env.DEV ? "dev" : __MAU_BUILD_ID__, refresh => {
    toast({ kind: "info", placement: "top", title: t("build.available"), duration: 7_000,
      action: { label: t("build.refresh"), onClick: () => {
        if (!refresh()) toast({ kind: "info", placement: "top", title: t("build.deferred") });
      } } });
  }, () => recovery.snapshot() === "online" && !client.isMutating()
    && !document.querySelector('[role="dialog"],form')
    && !document.activeElement?.matches("input,textarea,[contenteditable=true]")), [client, t, toast]);
  return null;
}

function Root() {
  useEffect(watchSystemTheme, []);
  const [theme] = useThemePreference();
  const [language, setLanguageState] = useState<Language>(initialLanguage);
  const t = useMemo(() => translator(language), [language]);
  const i18n = useMemo(
    () => ({
      language,
      t,
      setLanguage(next: Language) {
        saveLanguage(next);
        setLanguageState(next);
      },
    }),
    [language, t],
  );
  // Shared components use Mau copy where it exists and their own English defaults otherwise.
  const translate = useCallback<ChatTranslate>(
    (key, values) =>
      key in dictionaries[language]
        ? t(key as MessageKey, values)
        : defaultLabels[key].replace(/\{(\w+)\}/g, (token, name: string) =>
            String(values?.[name] ?? token),
          ),
    [language, t],
  );
  const [client] = useState(() => {
    return new QueryClient({
      defaultOptions: {
        queries: {
          // Client errors are answers, not transient failures.
          retry: (count, error) =>
            !(
              error instanceof ApiError &&
              error.status >= 400 &&
              error.status < 500
            ) && count < 2,
        },
      },
    });
  });
  return (
    <I18n.Provider value={i18n}>
      <ChatProvider translate={translate}>
        <QueryClientProvider client={client}>
          <FrontendProvider language={language} theme={theme}>
            <ConfirmProvider>
              <ToastProvider>
                <DesktopNotices />
                <App />
              </ToastProvider>
            </ConfirmProvider>
          </FrontendProvider>
        </QueryClientProvider>
      </ChatProvider>
    </I18n.Provider>
  );
}

document.documentElement.lang = initialLanguage();
applyTheme();
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
