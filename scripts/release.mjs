import semanticRelease from 'semantic-release';
import { readFile, appendFile } from 'fs/promises';

async function main() {
  console.log('Starting semantic-release programmatically...');

  const config = JSON.parse(await readFile('.releaserc.json', 'utf-8'));
  const dryRun =
    process.env.DRY_RUN === 'true' || process.argv.includes('--dry-run');
  const result = await semanticRelease(
    { ...config, ...(dryRun ? { dryRun: true } : {}) },
    { env: process.env }
  );
  const GITHUB_OUTPUT = process.env.GITHUB_OUTPUT;

  if (result) {
    const { nextRelease, releases } = result;
    console.log(
      `Release determined: ${nextRelease.type} - ${nextRelease.version} (${nextRelease.gitTag})`
    );

    if (dryRun) {
      if (GITHUB_OUTPUT) {
        await appendFile(
          GITHUB_OUTPUT,
          `released=false\ntag_name=${nextRelease.gitTag}\n`
        );
      }
      return;
    }

    const githubRelease = releases.find(
      release => release.pluginName === '@semantic-release/github' && release.id
    );
    if (!GITHUB_OUTPUT) {
      console.warn(
        'Not in a GitHub Action environment. Skipping output file generation.'
      );
      if (githubRelease) {
        console.log(`GitHub release ID would be: ${githubRelease.id}`);
      }
      return;
    }

    await appendFile(GITHUB_OUTPUT, `released=true\n`);
    await appendFile(GITHUB_OUTPUT, `tag_name=${nextRelease.gitTag}\n`);

    if (githubRelease) {
      console.log(`Found GitHub release with ID: ${githubRelease.id}`);
      await appendFile(GITHUB_OUTPUT, `release_id=${githubRelease.id}\n`);
    } else {
      console.error(
        "Error: semantic-release ran, but couldn't find a valid GitHub release with an ID."
      );
      console.error(
        'This might happen if the GitHub publish plugin failed, was skipped, or did not return a release ID.'
      );
      console.error(
        "Full 'releases' array from semantic-release:",
        JSON.stringify(releases, null, 2)
      );
      process.exit(1);
    }
    console.log('Successfully wrote outputs to GITHUB_OUTPUT.');
  } else {
    console.log('No release published.');
    if (GITHUB_OUTPUT) {
      await appendFile(GITHUB_OUTPUT, `released=false\n`);
    }
  }
}

main().catch(err => {
  console.error('The automated release failed:', err);
  process.exit(1);
});
