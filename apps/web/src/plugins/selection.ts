import type { Selection, Source } from '../api/plugins.js';

export type SourceType = Selection['type'];

export const SOURCE_TYPES: readonly { readonly value: SourceType; readonly text: string }[] = [
  { value: 'npm', text: 'npm' },
  { value: 'github', text: 'GitHub release' },
  { value: 'local', text: 'File' },
];

export interface SelectionForm {
  type: SourceType;
  package: string;
  version: string;
  repository: string;
  tag: string;
  asset: string;
  digest: string;
  file: File | undefined;
}

/** Empty, or prepared for another version of what is installed. The version itself is never guessed. */
export function createForm(source?: Source): SelectionForm {
  const form: SelectionForm = {
    type: source?.type ?? 'npm',
    package: '',
    version: '',
    repository: '',
    tag: '',
    asset: '',
    digest: '',
    file: undefined,
  };
  if (source?.type === 'npm') form.package = source.package;
  if (source?.type === 'github') form.repository = source.repository;
  return form;
}

type Field = 'package' | 'version' | 'repository' | 'tag' | 'asset' | 'file';
const FIELDS: Readonly<Record<SourceType, readonly Field[]>> = {
  npm: ['package', 'version'],
  github: ['repository', 'tag', 'asset'],
  local: ['file'],
};

/** Only whether something is missing. What is valid is up to the server, which says so. */
export const missingIn = (form: SelectionForm): readonly Field[] =>
  FIELDS[form.type].filter((field) => {
    const value = form[field];
    return typeof value === 'string' ? value.trim() === '' : value === undefined;
  });

export function selectionOf(form: SelectionForm): Selection | undefined {
  if (missingIn(form).length > 0) return undefined;
  switch (form.type) {
    case 'npm':
      return { type: 'npm', package: form.package.trim(), version: form.version.trim() };
    case 'github':
      return {
        type: 'github',
        repository: form.repository.trim(),
        tag: form.tag.trim(),
        asset: form.asset.trim(),
      };
    case 'local':
      return form.file && { type: 'local', file: form.file };
  }
}
