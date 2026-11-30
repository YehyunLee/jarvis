/**
 * react-native-webview 14's root type declaration is `class WebView<P = undefined>
 * extends Component<WebViewProps & P>` — with P = undefined, its props become
 * `never` under current TypeScript. Same component, correctly typed.
 */
import { WebView as RNWebView, type WebViewProps } from "react-native-webview";
import type { ComponentType, Ref } from "react";

export type WebViewHandle = {
  goBack: () => void;
  goForward: () => void;
  reload: () => void;
  injectJavaScript: (script: string) => void;
};
export type { WebViewMessageEvent } from "react-native-webview";

export const WebView = RNWebView as unknown as ComponentType<WebViewProps & { ref?: Ref<WebViewHandle> }>;
