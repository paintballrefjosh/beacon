import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { Button } from '../ui/button.js';
import styles from './remote.module.css';

interface Props {
  message: string;
  retry: string;
  children: ReactNode;
}

/**
 * Keeps an error in one tab of the phone remote from leaving a blank page: the header and the
 * other tab stay usable, and the failed part can be opened again.
 */
export class RemoteBoundary extends Component<Props, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('The phone remote crashed', error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div className={styles.notice} role="alert" data-testid="remote-crashed">
        <p>{this.props.message}</p>
        <Button size="touch" variant="primary" onClick={() => this.setState({ failed: false })}>
          {this.props.retry}
        </Button>
      </div>
    );
  }
}
