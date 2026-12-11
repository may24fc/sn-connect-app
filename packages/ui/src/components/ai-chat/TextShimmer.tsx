import type * as React from 'react';
import { cn } from '../../utils/cn';

interface TextShimmerProps {
  children: string;
  as?: React.ElementType;
  className?: string;
  /**
   * Announce the text once, politely, when it appears (`role="status"`). Use it for a waiting
   * state such as "Thinking…"; leave it off for decorative shimmer text.
   */
  status?: boolean;
}

/**
 * Text with a highlight sweeping across the letters, in pure CSS (`text-shimmer` in the Tailwind
 * config): a theme-token gradient clipped to the text. With `prefers-reduced-motion` the gradient
 * and animation are removed and the text is static muted text.
 */
export function TextShimmer({
  children,
  as: Component = 'p',
  className,
  status = false,
}: TextShimmerProps) {
  return (
    <Component
      {...(status ? { role: 'status', 'aria-live': 'polite' } : {})}
      className={cn(
        'inline-block animate-text-shimmer bg-clip-text text-transparent [background-size:200%_100%]',
        '[background-image:linear-gradient(90deg,rgb(var(--muted-foreground))_0%,rgb(var(--foreground))_50%,rgb(var(--muted-foreground))_100%)]',
        'motion-reduce:animate-none motion-reduce:bg-none motion-reduce:text-muted-foreground',
        className
      )}
    >
      {children}
    </Component>
  );
}
