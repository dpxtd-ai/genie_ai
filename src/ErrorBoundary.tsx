import React from 'react';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || 'An unexpected application error occurred.'
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('Application ErrorBoundary caught error:', error, info);
  }

  render() {
    if (this.state.hasError) {
      let parsedFirestoreInfo: { error?: string; operationType?: string; path?: string } | null = null;
      try {
        const parsed = JSON.parse(this.state.message);
        if (parsed && typeof parsed.error === 'string' && parsed.operationType) {
          parsedFirestoreInfo = parsed;
        }
      } catch {
        // Non-JSON error message
      }

      return (
        <div className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-6 font-sans">
          <div className="max-w-lg w-full rounded-2xl border border-rose-500/30 bg-slate-900 p-6 shadow-2xl space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-rose-500/15 text-rose-400 flex items-center justify-center font-bold text-lg">
                !
              </div>
              <div>
                <h2 className="font-bold text-base text-white">Application Recovery Notice</h2>
                <p className="text-xs text-slate-400">
                  {parsedFirestoreInfo
                    ? `Firebase operation "${parsedFirestoreInfo.operationType}" on "${parsedFirestoreInfo.path || 'unknown'}" encountered an issue.`
                    : 'Something went wrong while rendering the interface.'}
                </p>
              </div>
            </div>
            <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-rose-300 break-words">
              {parsedFirestoreInfo?.error || this.state.message}
            </div>
            <button
              onClick={() => {
                this.setState({ hasError: false, message: '' });
                window.location.reload();
              }}
              className="px-4 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white">
              Reload Application
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
