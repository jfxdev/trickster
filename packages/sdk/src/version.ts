import gtr from 'semver/ranges/gtr.js';
import satisfies from 'semver/functions/satisfies.js';
import valid from 'semver/functions/valid.js';
import validRange from 'semver/ranges/valid.js';

/** Version of this SDK. Kept equal to the package version by a test. */
export const SDK_VERSION = '0.1.0';

const ABOVE_ANY_RELEASE = '999999.999999.999999';

export function isExactVersion(value: string): boolean {
  return valid(value) === value;
}

/** A supported SDK range must be valid SemVer and must have an upper bound. */
export function isSdkRange(range: string): boolean {
  return validRange(range) !== null && gtr(ABOVE_ANY_RELEASE, range);
}

export function isSdkCompatible(range: string, sdkVersion: string = SDK_VERSION): boolean {
  return isSdkRange(range) && satisfies(sdkVersion, range);
}
