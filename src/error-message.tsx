import { useState, type ReactNode } from 'react';

// An error with a close button. Without onDismiss it hides itself until the message changes.
export function ErrorMessage({ message, className = 'panel-note error', onDismiss, children }: {
  message: string; className?: string; onDismiss?: () => void; children?: ReactNode;
}) {
  const [dismissed, setDismissed] = useState<string>();
  if (!message || (!onDismiss && dismissed === message)) return null;
  return <div className={`${className} dismissible-error`} role="alert">
    <div className="dismissible-error-text">{message}{children}</div>
    <button type="button" className="close-icon error-dismiss" aria-label="Dismiss error" title="Dismiss"
      onClick={() => onDismiss ? onDismiss() : setDismissed(message)} />
  </div>;
}
