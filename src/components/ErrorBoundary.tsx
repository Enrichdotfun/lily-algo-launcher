import { Component, type ErrorInfo, type ReactNode } from "react";

type Props = { children: ReactNode };
type State = { error: Error | null };

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[app error]", error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div style={{ display: "grid", placeItems: "center", height: "100vh", textAlign: "center", padding: 24 }}>
          <div>
            <h1 style={{ margin: 0, fontWeight: 900 }}>Something broke</h1>
            <p style={{ color: "var(--muted)", maxWidth: 460 }}>
              {this.state.error.message || "Unexpected error."}
            </p>
            <button className="btn btn-ink" onClick={() => location.reload()}>Reload</button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
