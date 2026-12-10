import React from 'react';

interface Props {
  children: React.ReactNode;
  label?: string;
}

interface State {
  error: Error | null;
}

export default class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error(`[ErrorBoundary${this.props.label ? `:${this.props.label}` : ''}]`, error, info.componentStack);
  }

  private handleReset = () => {
    this.setState({ error: null });
  };

  render() {
    if (this.state.error) {
      return (
        <div className="min-h-[300px] flex items-center justify-center p-6 text-gray-200">
          <div className="max-w-md w-full rounded-lg border border-red-800/70 bg-gray-900 p-5">
            <div className="text-sm font-semibold text-red-400 mb-1">
              {this.props.label ? `${this.props.label} encountered an error` : 'Something went wrong'}
            </div>
            <p className="text-xs text-gray-300 font-mono break-words mb-4">
              {this.state.error.message || String(this.state.error)}
            </p>
            <button
              type="button"
              onClick={this.handleReset}
              className="px-3 py-1.5 rounded bg-gray-800 hover:bg-gray-700 text-xs font-medium text-gray-100 border border-gray-700"
            >
              Retry
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
