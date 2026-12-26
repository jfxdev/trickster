import axe, { type AxeResults } from 'axe-core';
import type { Page } from 'playwright-core';
import { inPage } from './browser.js';

/** Everything that axe-core finds, as short lines. */
export async function violations(page: Page): Promise<string[]> {
  // As a script of the browser and not of the page, whose policy would rightly refuse it.
  await inPage(page, axe.source);
  const { violations: found } = await inPage<AxeResults>(page, 'axe.run(document)');
  return found.flatMap(({ id, nodes }) =>
    nodes.map((node) => `${id}: ${node.target.join(' ')} ${node.failureSummary ?? ''}`),
  );
}
