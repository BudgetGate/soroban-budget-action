import * as fs from 'fs';
import * as path from 'path';

// The README's report pictures (#180): every picture exists in light and dark, has a text
// alternative, is small, and is allowed by the malware scan's binary list.
describe('README report pictures', () => {
  const root = path.join(__dirname, '..');
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const allowed = fs.readFileSync(path.join(root, '.github', 'allowed-binaries.txt'), 'utf8').split(/\s+/).filter(Boolean);
  const pictures = [...readme.matchAll(/<picture><source media="\(prefers-color-scheme: dark\)" srcset="([^"]+)"><img src="([^"]+)" width="\d+" alt="([^"]*)"><\/picture>/g)];

  it('shows the regression, passing, how-to-read, no-baseline and failed reports', () => {
    expect(pictures.map((p) => path.basename(p[2]))).toEqual([
      'report-regression-light.png',
      'report-passing-light.png',
      'report-how-to-read-light.png',
      'report-no-baseline-light.png',
      'report-failed-light.png',
    ]);
  });

  it.each(['report-regression', 'report-passing', 'report-how-to-read', 'report-no-baseline', 'report-failed'])('%s has a light and a dark PNG under 200 KB, allowed by the malware scan', (name) => {
    const picture = pictures.find((p) => p[2].includes(`${name}-light`));
    expect(picture?.[1]).toBe(`docs/images/${name}-dark.png`);
    expect(picture?.[3].length).toBeGreaterThan(80);
    for (const theme of ['light', 'dark']) {
      const file = `docs/images/${name}-${theme}.png`;
      const data = fs.readFileSync(path.join(root, file));
      expect(data.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      expect(data.length).toBeLessThan(200 * 1024);
      expect(allowed).toContain(file);
    }
  });

  it('links each report to its pull request comment and run', () => {
    for (const [pr, comment, run] of [[11, 6500058093, 40898146078], [7, 6493506793, 40853059748], [27, 7777671330, 49844009111], [1, 6474905442, 40728868808]]) {
      expect(readme).toContain(`budgetgate-action-test/pull/${pr}#issuecomment-${comment}`);
      expect(readme).toContain(`budgetgate-action-test/actions/runs/${run}`);
    }
  });
});
