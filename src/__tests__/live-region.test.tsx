import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { LiveRegion } from '../components/ui/live-region';

describe('LiveRegion', () => {
  afterEach(cleanup);

  it('renders a polite status live region by default', () => {
    render(<LiveRegion>3 matching lines</LiveRegion>);
    const region = screen.getByRole('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.getAttribute('aria-atomic')).toBe('true');
    expect(region.textContent).toBe('3 matching lines');
    expect(region.className).not.toContain('sr-only');
  });

  it('renders an assertive alert live region when politeness is assertive', () => {
    render(<LiveRegion politeness="assertive">Transfer failed</LiveRegion>);
    const region = screen.getByRole('alert');
    expect(region.getAttribute('aria-live')).toBe('assertive');
    expect(region.getAttribute('aria-atomic')).toBe('true');
    expect(region.textContent).toBe('Transfer failed');
  });

  it('applies sr-only class when visuallyHidden is true', () => {
    render(<LiveRegion visuallyHidden>Hidden status</LiveRegion>);
    const region = screen.getByRole('status');
    expect(region.className).toContain('sr-only');
    expect(region.textContent).toBe('Hidden status');
  });

  it('stays mounted with live attributes before text is inserted', () => {
    const { rerender } = render(<LiveRegion>{null}</LiveRegion>);
    const initialNode = screen.getByRole('status');
    expect(initialNode.textContent).toBe('');

    rerender(<LiveRegion>Update complete</LiveRegion>);
    const updatedNode = screen.getByRole('status');
    expect(updatedNode).toBe(initialNode);
    expect(updatedNode.textContent).toBe('Update complete');
  });
});
