import { IconButton } from '../components/ui/icon-button';
import { IconToggle } from '../components/ui/icon-toggle';

// src/__tests__ is excluded from the production tsc pass; keep the API contract here.
export function iconPrimitiveTypeContract(translated: string) {
  return <>
    <IconButton aria-label={translated} />
    <IconToggle aria-label={translated} />
    {/* @ts-expect-error icon-only buttons must have an accessible name */}
    <IconButton />
    {/* @ts-expect-error an empty literal is not a name */}
    <IconButton aria-label="" />
    {/* @ts-expect-error icon-only toggles must have an accessible name */}
    <IconToggle />
    {/* @ts-expect-error an empty literal is not a name */}
    <IconToggle aria-label="" />
  </>;
}
