import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { useCallback, useEffect, useRef, useState } from "react";

export interface ToolResultLike<T> {
  isError?: boolean;
  structuredContent?: T;
  content?: Array<{ type?: string; text?: string }>;
}

function parsePayload<T>(result: ToolResultLike<T>): {
  data: T | null;
  error: string | null;
} {
  if (result.isError) {
    const msg =
      result.content?.find((item) => item.type === "text")?.text ??
      "Tool call failed.";
    return { data: null, error: msg };
  }
  if (result.structuredContent !== undefined) {
    return { data: result.structuredContent, error: null };
  }
  const text = result.content?.find((item) => item.type === "text")?.text;
  if (text) {
    try {
      return { data: JSON.parse(text) as T, error: null };
    } catch {
      return { data: null, error: null };
    }
  }
  return { data: null, error: null };
}

function applyThemeContext(context: ReturnType<App["getHostContext"]> | undefined) {
  if (!context) return;
  const theme = context.theme === "dark" ? "dark" : "light";
  document.documentElement.classList.toggle("dark", theme === "dark");
  applyDocumentTheme(theme);
  if (context.styles?.variables) {
    applyHostStyleVariables(context.styles.variables);
  }
  const insets = context.safeAreaInsets;
  if (insets) {
    document.body.style.padding = `${insets.top ?? 0}px ${insets.right ?? 0}px ${insets.bottom ?? 0}px ${insets.left ?? 0}px`;
  }
}

export function useMcpWidget<TData, TInput = Record<string, unknown>>(
  widgetName: string,
) {
  const appRef = useRef<App | null>(null);
  const [data, setData] = useState<TData | null>(null);
  const [toolInput, setToolInput] = useState<TInput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    const app = new App({ name: widgetName, version: "1.0.0" }, {});
    appRef.current = app;

    app.ontoolinput = (params) => {
      setToolInput((params?.arguments as TInput) ?? null);
    };

    app.ontoolresult = (result) => {
      const parsed = parsePayload<TData>(result as ToolResultLike<TData>);
      setError(parsed.error);
      if (parsed.data !== null) {
        setData(parsed.data);
      }
    };

    app.onhostcontextchanged = (nextContext) => {
      applyThemeContext(nextContext);
    };

    void app
      .connect()
      .then(() => {
        setConnected(true);
        applyThemeContext(app.getHostContext());
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : "Failed to connect widget.");
      });
  }, [widgetName]);

  const callTool = useCallback(
    async <TResult = unknown>(
      name: string,
      args: Record<string, unknown>,
    ): Promise<{ data: TResult | null; error: string | null }> => {
      const app = appRef.current;
      if (!app) {
        return { data: null, error: "Widget host connection is not ready yet." };
      }
      const res = (await app.callServerTool({
        name,
        arguments: args,
      })) as ToolResultLike<TResult>;
      return parsePayload<TResult>(res);
    },
    [],
  );

  const sendMessage = useCallback(async (text: string) => {
    const app = appRef.current;
    if (!app) return;
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text }],
    });
  }, []);

  return { data, setData, toolInput, error, setError, connected, callTool, sendMessage };
}
