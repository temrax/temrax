// The run's bound project tools (row M7.6n): a step's tool is looked up in the environment profile
// first, then in the launchers the run bound, which are no part of the profile the plan binds; a
// tool in neither leaves its obligation unresolved. Each case beside its twin, each run in a world
// of its own (a run leaves its reports in the checkout); invented toy tools.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { environmentProfileDigest, executePlan, type ToolCommand } from '../src/index.ts';
import { executionWorld, toyEnvironment, toyTools } from './support/execution.ts';
import { allGreen, executed, resultOf } from './support/claim-18-cases.ts';
import { temporaryFolder } from './support/world.ts';

/**
 * A world whose plan binds a profile without the build step's tool (only the toy Node), with that
 * profile's tools and the build step's toy compiler apart from it.
 */
async function boundWorld(t: TestContext) {
  const own = toyTools(temporaryFolder(t, 'profile-tools'));
  const world = await executionWorld(t, {
    profile: environmentProfileDigest(toyEnvironment, new Map([['node', own.get('node')!]])),
  });
  const full = world.input(allGreen).tools;
  return {
    world,
    node: full.get('node')!,
    tools: new Map([['node', full.get('node')!]]),
    compiler: full.get('toy-compiler')!,
  };
}

test('a project tool runs from the launchers the run bound, apart from the profile; one in neither blocks', async (t) => {
  // Bound by the run: the build step runs, and the profile the plan bound still holds.
  {
    const { world, tools, compiler } = await boundWorld(t);
    const run = executed(
      await executePlan(
        world.input(allGreen, { tools, launchers: new Map([['toy-compiler', compiler]]) }),
      ),
    );
    assert.equal(resultOf(run, world, 'build').outcome, 'passed');
    assert.equal(run.verdict, 'passed');
  }
  // Its twin: the tool in neither table leaves the build unresolved; the others run.
  {
    const { world, tools } = await boundWorld(t);
    const run = executed(await executePlan(world.input(allGreen, { tools })));
    const build = resultOf(run, world, 'build');
    assert.ok(build.outcome === 'blocked' && build.reason === 'tool_unresolved');
    assert.equal(resultOf(run, world, 'alpha').outcome, 'passed');
    assert.equal(run.verdict, 'blocked');
    assert.equal(run.reason, 'runner_unqualified');
  }
});

test('the launchers are no part of the profile, and never replace a tool the profile holds', async (t) => {
  const other = join(temporaryFolder(t, 'other-launcher'), 'other-compiler');
  writeFileSync(other, 'another toy compiler');
  const moved: ToolCommand = { executable: other, args: ['--toy-compile'] };
  // Another launcher than before changes no profile: the run starts and the build runs it.
  {
    const { world, tools } = await boundWorld(t);
    const run = executed(
      await executePlan(
        world.input(allGreen, { tools, launchers: new Map([['toy-compiler', moved]]) }),
      ),
    );
    assert.equal(resultOf(run, world, 'build').outcome, 'passed');
    assert.ok(world.witnessed.some((call) => call.command.executable === other));
  }
  // A launcher under the name of a profile tool: the test steps still run the profile's Node.
  {
    const { world, tools, compiler, node } = await boundWorld(t);
    const run = executed(
      await executePlan(
        world.input(allGreen, {
          tools,
          launchers: new Map([
            ['toy-compiler', compiler],
            ['node', moved],
          ]),
        }),
      ),
    );
    assert.equal(run.verdict, 'passed');
    // Every command ran the profile's Node or the bound compiler, never the launcher named `node`.
    assert.ok(world.witnessed.some((call) => call.command.executable === node.executable));
    assert.ok(world.witnessed.every((call) => call.command.executable !== moved.executable));
  }
});
