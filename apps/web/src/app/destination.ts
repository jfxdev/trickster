// Where to go after signing in. In memory, because a parameter of the address could be written by anybody.
let destination = '/';

export function rememberDestination(path: string): void {
  destination = path;
}

/** The page that was asked for, once. */
export function takeDestination(): string {
  const path = destination;
  destination = '/';
  return path;
}
