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
} from "@tanstack/react-query";
import {
  ChatProvider,
  defaultLabels,
  type ChatTranslate,
} from "@olorinm/agent-ui";
import { ConfirmProvider, ToastProvider } from "@olorinm/agent-ui/app";
import { FrontendProvider } from "@olorinm/agent-ui/pages";
import "@olorinm/agent-ui/pages.css";
// The design-system tokens and components; after the frontend bundle so the shared surfaces use this version.
import "@olorinm/agent-ui/app.css";
import "./styles.css";
import { ApiError } from "./api/http";
import { recovery } from "./api/recovery";
import { App } from "./app";
import {
  dictionaries,
  I18n,
  initialLanguage,
  saveLanguage,
  translator,
  type Language,
  type MessageKey,
} from "./i18n";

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
  useEffect(() => startBuildVersionWatcher(import.meta.env.DEV ? "dev" : __MAU_BUILD_ID__, () => recovery.snapshot() === "online" && !client.isMutating() && !document.querySelector('[role="dialog"],form') && !document.activeElement?.matches("input,textarea,[contenteditable=true]")), [client]);
  return (
    <I18n.Provider value={i18n}>
      <ChatProvider translate={translate}>
        <QueryClientProvider client={client}>
          <FrontendProvider language={language} theme={theme}>
            <ConfirmProvider>
              <ToastProvider>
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
