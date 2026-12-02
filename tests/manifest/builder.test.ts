import { describe, it, expect, vi } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { buildManifest } from '../../src/manifest/builder.js';
import { validateWorkflow } from '../../src/workflow/parser.js';
import { resolveChainTree, flattenChains } from '../../src/workflow/chain-tree.js';
import { createRegistry } from '../../src/expressions/loader.js';
import { loadExpressionRegistry } from '../../src/expressions/loader.js';
import type { ResolvedEvent } from '../../src/workflow/parser.js';
import type { IronMonkeyConfig } from '../../src/config/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMAS_DIR = path.resolve(__dirname, '../../schemas/cdevents');
const EXPRESSIONS_DIR = path.resolve(__dirname, '../../expressions');
const WORKFLOWS_DIR = path.resolve(__dirname, '../../catalog');

const singleEvent: ResolvedEvent = {
  id: 'build-started',
  type: 'dev.cdevents.build.started.0.3.0',
  tool: 'jenkins',
  source: '',
  pipeline: 'my-pipeline',
  timeout_ms: 1000,
  min_wait_ms: 100,
  subject: { id: 'build-started' },
  origin: 'event',
};

const twoEvents: ResolvedEvent[] = [
  { ...singleEvent, id: 'build-started', type: 'dev.cdevents.build.started.0.3.0' },
  {
    id: 'build-finished',
    type: 'dev.cdevents.build.finished.0.3.0',
    tool: 'jenkins',
    source: '',
    pipeline: 'my-pipeline',
    timeout_ms: 100,
    min_wait_ms: 0,
    subject: { id: 'build-finished' },
    origin: 'event',
  },
];

const config: IronMonkeyConfig = {
  buses: { default: { type: 'rabbitmq', url: 'amqp://localhost' } },
  tools: { jenkins: { source: 'dev/jenkins' } },
  schemasPath: SCHEMAS_DIR,
};

const meta = { id: 'test-wf', name: 'test-workflow' };

describe('buildManifest', () => {
  it('builds a manifest with the correct shape', async () => {
    const manifest = await buildManifest(meta, [singleEvent], config, { noConduit: true });

    expect(manifest.workflowId).toBe('test-wf');
    expect(manifest.workflowName).toBe('test-workflow');
    expect(manifest.chainIdSource).toBe('fallback');
    expect(manifest.chainId).toMatch(/^urn:sol-duara:fallback:/);
    expect(manifest.events).toHaveLength(1);
  });

  it('sets targetBus on every manifest entry', async () => {
    const manifest = await buildManifest(meta, [singleEvent], config, {
      noConduit: true,
      busName: 'my-bus',
    });
    expect(manifest.events.every((e) => e.targetBus === 'my-bus')).toBe(true);
  });

  it('defaults targetBus to "default" when busName is not provided', async () => {
    const manifest = await buildManifest(meta, [singleEvent], config, { noConduit: true });
    expect(manifest.events[0].targetBus).toBe('default');
  });

  it('marks the last event as isLast', async () => {
    const manifest = await buildManifest(meta, twoEvents, config, { noConduit: true });
    expect(manifest.events[manifest.events.length - 1].isLast).toBe(true);
    expect(manifest.events[0].isLast).toBe(false);
  });

  it('produces deterministic IDs with a seed', async () => {
    const m1 = await buildManifest(meta, [singleEvent], config, { noConduit: true, seed: 42 });
    const m2 = await buildManifest(meta, [singleEvent], config, { noConduit: true, seed: 42 });
    expect(m1.events[0].eventId).toBe(m2.events[0].eventId);
  });

  it('uses the tool source from config when workflow source is blank', async () => {
    const manifest = await buildManifest(meta, [singleEvent], config, { noConduit: true });
    expect(manifest.events[0].source).toBe('dev/jenkins');
  });

  it('prefers workflow source over config tool source', async () => {
    const withSource: ResolvedEvent = { ...singleEvent, source: 'https://custom.example.com/' };
    const manifest = await buildManifest(meta, [withSource], config, { noConduit: true });
    expect(manifest.events[0].source).toBe('https://custom.example.com/');
  });

  it('emits specversion 0.6.0-draft in every event context', async () => {
    const manifest = await buildManifest(meta, [singleEvent], config, { noConduit: true });
    expect(manifest.events[0].payload.context.specversion).toBe('0.6.0-draft');
  });

  it('stamps context.workflowId on every event, main chain and sub-chains alike', async () => {
    // workflowId rides beside chainId (CDEvents vocabulary; workflowId is our
    // addition), and the events door refuses an arrival that identifies no
    // workflow. It is also how a tool
    // says WHICH workflow it is running — the same id it queries with — so an
    // arrival can be identified from the arrival alone, by a consumer that
    // cannot hold context from a webhook it has no reason to trust.
    const wf = await validateWorkflow(
      path.join(WORKFLOWS_DIR, 'cdcon-2026-anchored-release-showcase.workflow.yaml'),
    );
    const registry = loadExpressionRegistry(EXPRESSIONS_DIR);
    const manifest = await buildManifest(
      { id: wf.workflow.id, name: wf.workflow.name },
      resolveChainTree(wf, registry),
      { ...config, tools: {} },
      { noConduit: true },
    );

    // The showcase carries sub-chains; an event on one of those identifies the
    // same workflow as the main line, because it is the same run.
    const every = [...manifest.events, ...(manifest.detachedChains ?? []).flatMap((c) => c.events)];
    expect(every.length).toBeGreaterThan(manifest.events.length);
    for (const e of every) {
      expect(e.payload.context.workflowId).toBe('cdcon-2026-anchored-release-showcase');
    }
  });

  it('declares workflowId in every sanctioned context schema, so it validates', async () => {
    // The sanctioned context blocks set `additionalProperties: false`, so a
    // member we emit but do not declare fails validation on every event. This
    // guards the pairing itself: chainId without workflowId beside it is the
    // drift to catch.
    const { loadSchemasFromDir } = await import('../../src/schema/loader.js');
    const schemas = await loadSchemasFromDir(SCHEMAS_DIR);
    const missing: string[] = [];
    for (const [type, schema] of schemas) {
      const props = (
        schema as { properties?: { context?: { properties?: Record<string, unknown> } } }
      ).properties?.context?.properties;
      if (props === undefined || props.chainId === undefined) continue;
      if (props.workflowId === undefined) missing.push(type);
    }
    expect(missing).toEqual([]);
  });

  it('emits CDEvents-spec PATH links on the second-and-later events', async () => {
    const manifest = await buildManifest(meta, twoEvents, config, { noConduit: true });
    const links = manifest.events[1].payload.context.links;
    expect(Array.isArray(links)).toBe(true);
    expect((links as unknown[])[0]).toMatchObject({ linkType: 'PATH' });
    expect((links as unknown[])[0]).toMatchObject({
      from: { contextId: manifest.events[0].eventId },
    });
  });

  it('reports an unknown CDEvent type (§6.2 failure mode)', async () => {
    const badEvent: ResolvedEvent = {
      ...singleEvent,
      type: 'dev.cdevents.unknown.event.9.9.9',
    };
    await expect(buildManifest(meta, [badEvent], config, { noConduit: true })).rejects.toThrow(
      /unknown CDEvent type unknown\.event/,
    );
  });

  it('throws when no schema exists for a resolved version', async () => {
    // approval.* is in the version catalog but ships no bundled payload
    // schema — resolution succeeds, the schema lookup is what fails.
    const badEvent: ResolvedEvent = {
      ...singleEvent,
      type: 'dev.cdevents.approval.created',
    };
    await expect(buildManifest(meta, [badEvent], config, { noConduit: true })).rejects.toThrow(
      /No schema found for event type 'dev\.cdevents\.approval\.created\.0\.1\.0' \(resolved from 'dev\.cdevents\.approval\.created'\)/,
    );
  });

  it('sets targetBus to the same value for all events in a single run', async () => {
    const manifest = await buildManifest(meta, twoEvents, config, {
      noConduit: true,
      busName: 'staging',
    });
    const buses = manifest.events.map((e) => e.targetBus);
    expect(new Set(buses).size).toBe(1);
    expect(buses[0]).toBe('staging');
  });

  it('spaces events by an exact interval when the interval override is set', async () => {
    // interval override => precise cadence, no jitter. Verify the timestamp
    // deltas across the manifest equal exactly the requested interval.
    const manifest = await buildManifest(meta, twoEvents, config, {
      noConduit: true,
      interval: 2000,
    });
    const ts = manifest.events.map((e) => Date.parse(e.payload.context.timestamp as string));
    expect(ts[1] - ts[0]).toBe(2000);
  });

  it('uses the jittered default cadence (>= 900ms) when no interval is set', async () => {
    // twoEvents declares min_wait=100/timeout=1000 then min_wait=0/timeout=100.
    // With the default policy every inter-event delay is floored at 900ms, so
    // a fixed seed yields a deterministic delta of at least the floor.
    const manifest = await buildManifest(meta, twoEvents, config, {
      noConduit: true,
      seed: 42,
    });
    const ts = manifest.events.map((e) => Date.parse(e.payload.context.timestamp as string));
    expect(ts[1] - ts[0]).toBeGreaterThanOrEqual(900);
  });
});

describe('buildManifest — real workflow end-to-end', () => {
  it('builds a schema-valid manifest from a real catalog workflow', async () => {
    const wf = await validateWorkflow(
      path.join(WORKFLOWS_DIR, 'cdcon-2026-jenkins-spinnaker-demo.workflow.yaml'),
    );
    const registry = loadExpressionRegistry(EXPRESSIONS_DIR);
    const mainChain = resolveChainTree(wf, registry);

    const cfg: IronMonkeyConfig = {
      buses: { default: { type: 'rabbitmq', url: 'amqp://localhost' } },
      tools: {
        'jenkins-prod': { source: 'https://jenkins.spin-dev.io/' },
        'gke-prod': { source: 'https://gke.spin-dev.io/auth' },
      },
      schemasPath: SCHEMAS_DIR,
    };

    const manifest = await buildManifest(
      { id: wf.workflow.id, name: wf.workflow.name },
      mainChain,
      cfg,
      { noConduit: true },
    );

    expect(manifest.workflowId).toBe('cdcon-2026-jenkins-spinnaker-demo');
    expect(manifest.events.length).toBeGreaterThan(5);
    expect(manifest.events[0].payload.context.specversion).toBe('0.6.0-draft');
    expect(manifest.events[manifest.events.length - 1].isLast).toBe(true);
    // Every event must have a valid payload type matching the CDEvents format
    for (const e of manifest.events) {
      expect(e.payload.context.type).toMatch(/^dev\.cdevents\./);
    }
  });
});

describe('buildManifest — chain-id acquisition without --no-conduit', () => {
  it('falls back offline when conduit is unconfigured (no daemon to answer)', async () => {
    const manifest = await buildManifest(meta, [singleEvent], config, { noConduit: false });
    expect(manifest.chainIdSource).toBe('fallback');
    expect(manifest.chainId).toMatch(/^urn:sol-duara:fallback:/);
  });
});

describe('buildManifest — the chain handshake', () => {
  const CONDUIT_CFG: IronMonkeyConfig = {
    buses: { default: { type: 'rabbitmq', url: 'amqp://localhost' } },
    tools: {},
    schemasPath: SCHEMAS_DIR,
    conduit: { url: 'http://conduit.example:8080' },
  };

  /**
   * Conduit names a workflow by its group and its id, so a build that reaches
   * the handshake names a group. The file-wide `meta` names none: it is what a
   * run without Conduit builds with.
   */
  const opsMeta = { id: 'test-wf', name: 'test-workflow', group: 'ops' };

  /**
   * What the answer calls the workflow: its entity ID, a UUID — not the
   * workflow file's id. Nothing is compared with it.
   */
  const WORKFLOW_ENTITY_ID = '0b6c1f1e-5d3a-4c2e-9a1f-1a2b3c4d5e01';

  /** The answered chain set, in the shape the line actually returns. */
  const chainsResponse = (chains: Record<string, string>, status = 200) => ({
    ok: status < 400,
    status,
    text: async () =>
      JSON.stringify({
        runId: chains.root,
        workflowId: WORKFLOW_ENTITY_ID,
        executionId: 'whatever-the-caller-sent',
        chains,
      }),
  });

  const ROOT = '99999999-aaaa-4bbb-8ccc-dddddddddddd';

  /** The refusal, word for word: an operator reads it, and it names both ways out. */
  const NO_GROUP =
    "workflow 'test-wf' names no group: Conduit names a workflow by its group and its id, " +
    'as group/id. Add a group to the workflow file, or run with --no-conduit.';

  it('acquires every chain in ONE GET and runs on the id the authority minted', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(chainsResponse({ root: ROOT })));
    try {
      const manifest = await buildManifest(opsMeta, [singleEvent], CONDUIT_CFG, {
        noConduit: false,
      });
      expect(manifest.chainId).toBe(ROOT);
      expect(manifest.chainIdSource).toBe('conduit');
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [
        string,
        { method: string },
      ];
      expect(init.method).toBe('GET');
      const parsed = new URL(url);
      expect(parsed.origin + parsed.pathname).toBe('http://conduit.example:8080/api/v1/chains');
      // The workflow is named by its group and its id; the id alone answers 404.
      expect(parsed.searchParams.get('workflow')).toBe('ops/test-wf');
      // The handshake is REFUSED without a tool, and the run is keyed
      // `tool + ":" + execution` — so both must actually be on the wire.
      expect(parsed.searchParams.get('tool')).toBe('iron-monkey');
      expect(parsed.searchParams.get('execution')).toBe(manifest.runId);
      // The answer's `workflowId` is a UUID, and the build above succeeded on
      // it. The events still carry the workflow file's id, by itself.
      expect(manifest.workflowId).toBe('test-wf');
      expect(manifest.events[0].payload.context.workflowId).toBe('test-wf');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refuses a workflow that names no group before asking Conduit', async () => {
    vi.stubGlobal('fetch', vi.fn());
    try {
      await expect(
        buildManifest({ id: 'test-wf', name: 'test-workflow' }, [singleEvent], CONDUIT_CFG, {
          noConduit: false,
        }),
      ).rejects.toThrow(new Error(NO_GROUP));
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refuses a group that is only spaces', async () => {
    vi.stubGlobal('fetch', vi.fn());
    try {
      await expect(
        buildManifest(
          { id: 'test-wf', name: 'test-workflow', group: '   ' },
          [singleEvent],
          CONDUIT_CFG,
          { noConduit: false },
        ),
      ).rejects.toThrow(new Error(NO_GROUP));
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('trims the group and the id', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(chainsResponse({ root: ROOT })));
    try {
      await buildManifest(
        { id: ' test-wf ', name: 'n', group: ' ops ' },
        [singleEvent],
        CONDUIT_CFG,
        { noConduit: false },
      );
      const [url] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [string];
      expect(new URL(url).searchParams.get('workflow')).toBe('ops/test-wf');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a run without Conduit needs no group', async () => {
    const manifest = await buildManifest(
      { id: 'test-wf', name: 'test-workflow' },
      [singleEvent],
      config,
      { noConduit: true },
    );
    expect(manifest.chainIdSource).toBe('fallback');
  });

  it('--no-conduit needs no group, even past a configured Conduit', async () => {
    // The refusal names --no-conduit as a way out, so it has to be one.
    vi.stubGlobal('fetch', vi.fn());
    try {
      const manifest = await buildManifest(
        { id: 'test-wf', name: 'test-workflow' },
        [singleEvent],
        CONDUIT_CFG,
        { noConduit: true },
      );
      expect(manifest.chainIdSource).toBe('fallback');
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('asks under the configured tool identity when one is named', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(chainsResponse({ root: ROOT })));
    try {
      await buildManifest(
        opsMeta,
        [singleEvent],
        { ...CONDUIT_CFG, conduit: { url: 'http://conduit.example:8080', tool: 'jenkins-prod' } },
        { noConduit: false },
      );
      const [url] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [string];
      expect(new URL(url).searchParams.get('tool')).toBe('jenkins-prod');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('fails the run BEFORE emitting when the two derivations name different chains', async () => {
    // The daemon names a chain this producer never derived: two documents
    // under one workflow id. Emitting anyway would put every event of the
    // unmatched chain on an id the authority refuses.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(chainsResponse({ root: ROOT, 'p6.s0': 'other-id' })),
    );
    try {
      await expect(
        buildManifest(opsMeta, [singleEvent], CONDUIT_CFG, { noConduit: false }),
      ).rejects.toThrow(/handshake mismatch — two documents under one workflow id/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('names both derivations in the mismatch, so the divergence is diagnosable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(chainsResponse({ root: ROOT, 'p6.s0': 'other-id' })),
    );
    try {
      await buildManifest(opsMeta, [singleEvent], CONDUIT_CFG, { noConduit: false });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect((err as Error).message).toContain('producer derived: root');
      expect((err as Error).message).toContain('daemon answered:  p6.s0, root');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refuses to proceed when the daemon answers unusably', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({ ok: true, status: 200, text: async () => 'not json' }),
    );
    try {
      await expect(
        buildManifest(opsMeta, [singleEvent], CONDUIT_CFG, { noConduit: false }),
      ).rejects.toThrow(/unusable body/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('surfaces a refusal rather than minting locally behind it', async () => {
    // A daemon that is ANSWERING must never be routed around: the fallback id
    // would be refused at the door on every single event.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: 'expected ?workflow=&tool=' }),
      }),
    );
    try {
      await expect(
        buildManifest(opsMeta, [singleEvent], CONDUIT_CFG, { noConduit: false }),
      ).rejects.toThrow(/HTTP 400/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('lets Conduit OUTRANK a chainId the bus supplied', async () => {
    // A bus-supplied id is only usable if that bus got it from the authority,
    // which the producer cannot verify. Letting it win silently means the
    // handshake is never made and every event is refused.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(chainsResponse({ root: ROOT })));
    try {
      const manifest = await buildManifest(opsMeta, [singleEvent], CONDUIT_CFG, {
        noConduit: false,
        chainId: 'bus-minted-id',
        chainIdSource: 'bus',
      });
      expect(manifest.chainId).toBe(ROOT);
      expect(manifest.chainIdSource).toBe('conduit');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('still honours a bus-supplied chainId when no Conduit is configured', async () => {
    const noConduitCfg: IronMonkeyConfig = { ...CONDUIT_CFG, conduit: undefined };
    const manifest = await buildManifest(meta, [singleEvent], noConduitCfg, {
      noConduit: false,
      chainId: 'bus-minted-id',
      chainIdSource: 'bus',
    });
    expect(manifest.chainId).toBe('bus-minted-id');
    expect(manifest.chainIdSource).toBe('bus');
  });

  it('falls back offline when no daemon answers the handshake', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('ECONNREFUSED')));
    try {
      const manifest = await buildManifest(opsMeta, [singleEvent], CONDUIT_CFG, {
        noConduit: false,
      });
      expect(manifest.chainIdSource).toBe('fallback');
      expect(manifest.chainId).toMatch(/^urn:sol-duara:fallback:/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('buildManifest — §6.1 wire types', () => {
  it('stamps the RESOLVED type on the wire while the derivation keeps the authored form', async () => {
    const chain = resolveChainTree(
      {
        workflow: {
          id: 'wf-versionless',
          name: 'wf-versionless',
          defaults: { tool: 't', source: 'https://t.example/' },
          produces: [
            { event: 'dev.cdevents.pipelinerun.started' },
            { event: 'dev.cdevents.build.started:^0.3.0' },
          ],
        },
      } as never,
      createRegistry([]),
    );
    const manifest = await buildManifest(
      { id: 'wf-versionless', name: 'wf-versionless' },
      chain,
      config,
      { noConduit: true },
    );

    // Wire: concrete resolved versions, in both the event row and the payload.
    expect(manifest.events.map((e) => e.type)).toEqual([
      'dev.cdevents.pipelinerun.started.0.3.0',
      'dev.cdevents.build.started.0.3.0',
    ]);
    expect(manifest.events.map((e) => e.payload.context.type)).toEqual([
      'dev.cdevents.pipelinerun.started.0.3.0',
      'dev.cdevents.build.started.0.3.0',
    ]);
    // Derivation/register currency: the authored strings, untouched.
    expect(flattenChains(chain)[0].events.map((e) => e.type)).toEqual([
      'dev.cdevents.pipelinerun.started',
      'dev.cdevents.build.started:^0.3.0',
    ]);
  });
});
