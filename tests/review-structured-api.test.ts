import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import * as structured from '../src/pipeline/parsing/structured.js';
import {
  analyzeBoundary,
  diagnosticsOf,
  fixtureFiles,
  pipelineFiles,
  TEXT_PARSERS,
} from './helpers/structured-boundary.js';

/**
 * The boundary between the structured side of a review and the tolerant one.
 *
 * A stage of the pipeline reads an answer the backend validated against the
 * schema of its request. The tolerant parsers read an answer a person wrote,
 * and normalising one is exactly what a structured stage must never do: the
 * answer of a schema-driven request is a value that either matches the
 * contract or fails it. The rule used to be a comment in `findings.ts`; these
 * tests hold it, so that a stage cannot drift back by an import that looks
 * like every other one.
 *
 * The rule is read out of the syntax of the sources, with the compiler of the
 * project: a search of the text of a file cannot see an alias, a namespace or
 * a dynamic import, and the bypass it lets through is the bypass the rule
 * exists to close. What the rule asks about is the IDENTITY of a symbol —
 * what a name stands for, not how it is spelled — so every way to a parser
 * ends at the same declaration, and it is caught there.
 *
 * The analysis itself is in `tests/helpers/structured-boundary.ts`: this file
 * is the rule, the fixtures and the assertions.
 */

const ROOT = path.join(import.meta.dirname, '..');
const PIPELINE = path.join(ROOT, 'src', 'pipeline');
const FACADE = path.join(PIPELINE, 'parsing', 'structured.ts');
const FINDINGS = path.join(PIPELINE, 'findings.ts');
const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'structured-boundary');

/**
 * The fixtures that are allowed: the facade, and the loaders that are not the
 * loader of Node.
 */
const ALLOWED = [
  // The public facade of the structured parsers.
  'facade-ok.ts',
  // A function of the project that happens to be named `require`.
  'local-require.ts',
  // A loader of the project, declared in a declaration file of its own.
  'user-require.ts',
  'user-loader.d.ts',
  // The factory of a loader of the project, and an object of the project that
  // holds a loader: neither of them is the loader of Node.
  'user-create-require.ts',
  'user-loader-object.ts',
  // A function of the project that is called `createRequire`, and the factory
  // of the project that is taken out of the module of the project: neither of
  // them is the factory of Node.
  'user-create-require-local.ts',
  'user-create-require-destructured.ts',
  // The bind of a loader of the project: it binds nothing of Node.
  'user-loader-bind.ts',
  // The require of the project, taken out of an object of the project.
  'user-loader-destructured.ts',
  // A key of an object that is spelled like the parser, with a value of
  // its own: it is not the parser.
  'object-key-value.ts',
  'object-key-other.ts',
  // An object of the project, and the namespace of a module that offers no
  // tolerant parser: neither of them is the module of the parsers.
  'export-object.ts',
  'export-namespace-local.ts',
  // A module of the project that offers no tolerant parser, and the loading
  // of it.
  'local-module.ts',
  'require-local.ts',
];

/**
 * The errors a fixture is written to have, by the name of the file.
 *
 * A fixture that does not compile is a fixture whose symbols are not what the
 * analysis reads, so a fixture is either clean or it declares its errors
 * here. An error that is not declared fails the test.
 */
const EXPECTED_FIXTURE_ERRORS: Record<string, number[]> = {};

/** The files the analysis reads besides the sources of the project. */
const fixtures = fixtureFiles(FIXTURES);

/** The analysis of the boundary of this project. */
const boundary = analyzeBoundary(ROOT, fixtures);
const { checker, configFile, parsed, parsers, program } = boundary;

/** The source of a file of the project, as the compiler read it. */
function sourceOf(file: string): ts.SourceFile {
  const source = program.getSourceFile(file);
  if (!source) throw new Error(`the compiler did not read ${file}`);
  return source;
}

describe('the structured side of the review', () => {
  it('exports the structured readers and no tolerant one', () => {
    // What the pipeline may call, and what it may not: the module is the
    // list, and a name that is not here is not reachable through it.
    const exported = Object.keys(structured).sort();
    for (const name of [
      'parseStructuredFindings',
      'parseStructuredDecisions',
      'parseStructuredVerdicts',
      'parseStructuredAssessment',
    ]) {
      expect(exported, name).toContain(name);
    }
    // No entry point of the tolerant side is re-exported: a caller of this
    // module cannot reach one by a name it happens to know. The plan and the
    // identity of a finding are exported as well — they read no answer — and
    // they are the only names that are not a structured reader.
    const notReaders = exported.filter((name) => !name.startsWith('parseStructured'));
    expect(notReaders.sort()).toEqual([
      'decisionId',
      'findingId',
      'groundRequirements',
      'normalizeDecision',
      'normalizeTitle',
      'orderPlan',
      'reconcilePlan',
    ]);
  });

  it('knows every tolerant parser', () => {
    // The rule is only as good as its list: a parser that is not in it is a
    // parser the guard does not watch. Every name is checked here, so a
    // parser that leaves the module of the parsers fails the test instead of
    // quietly leaving the rule. The analysis itself throws when an export is
    // missing — a rule that lost a parser must not keep reporting a success.
    expect(parsers.map((parser) => parser.name).sort()).toEqual([...TEXT_PARSERS].sort());
    expect(program.getSourceFile(FINDINGS), 'the module of the parsers').toBeDefined();
    for (const parser of parsers) {
      // The parser is written in the module of the parsers: the declaration of
      // the symbol is the file the rule is about.
      expect(parser.file, `the declaration of \`${parser.name}\` is in findings.ts`).toBe(FINDINGS);
    }
  });

  it('reads a sound configuration', () => {
    // The program of the analysis is read out of the configuration of the
    // project: a configuration that cannot be read is a program that is not
    // the program of the project.
    expect(configFile.error, 'the configuration of the compiler').toBeUndefined();
    expect(diagnosticsOf(ROOT, parsed.errors), 'the configuration of the project').toEqual([]);
    expect(
      diagnosticsOf(ROOT, program.getGlobalDiagnostics()),
      'the options of the compiler',
    ).toEqual([]);
  });

  it('reads files that compile', () => {
    // The guard reads the symbols of a program: a program with errors is a
    // program whose symbols may be missing, and a missing symbol is a rule
    // that does not hold. This is NOT the typecheck of the project — the
    // program of the analysis has a rootDir of its own, so the sources are
    // compiled by `bun run typecheck`, with the configuration of the project.
    // This check only asks that the program of the analysis is sound.
    //
    // The sources of the project compile: the program of the guard must not
    // be built out of a broken one.
    const production = new Set(parsed.fileNames);
    const broken = [
      ...program.getSyntacticDiagnostics(),
      ...program.getSemanticDiagnostics(),
    ].filter((diagnostic) => diagnostic.file && production.has(diagnostic.file.fileName));
    expect(diagnosticsOf(ROOT, broken), 'the sources of the project').toEqual([]);
    // The fixtures compile as well: an error in a fixture is an error in the
    // very example the guard is proved by. A fixture that is written to have
    // an error declares it, and only that one.
    for (const file of fixtures) {
      const name = path.basename(file);
      const source = program.getSourceFile(file);
      if (!source) throw new Error(`the compiler did not read the fixture ${name}`);
      const diagnostics = [
        ...program.getSyntacticDiagnostics(source),
        ...program.getSemanticDiagnostics(source),
      ];
      expect(
        diagnostics.map((diagnostic) => diagnostic.code).sort((a, b) => a - b),
        `the fixture ${name} compiles`,
      ).toEqual(EXPECTED_FIXTURE_ERRORS[name] ?? []);
    }
  }, 60_000); // The check is a typecheck of the project: it takes the time it takes.

  it('watches every file of the pipeline', () => {
    // The scope of the boundary is the pipeline of the disk, not the files the
    // configuration of the project happens to compile: a file that is left out
    // of the program is a file the guard does not read, and the guard must say
    // so instead of reporting a success over a smaller pipeline.
    const onDisk = pipelineFiles(PIPELINE);
    expect(onDisk.length, 'the files of the pipeline').toBeGreaterThan(0);
    const inProgram = program
      .getSourceFiles()
      .filter((file) => file.fileName.startsWith(`${PIPELINE}${path.sep}`))
      .map((file) => file.fileName)
      .sort();
    expect(inProgram, 'every file of the pipeline is in the program').toEqual(onDisk);
  });

  it('keeps the pipeline off the text parsers', () => {
    // The pipeline reads a validated value: a call of a text parser in a
    // module of the pipeline is an answer that was scraped, and it is exactly
    // the mistake this boundary exists to prevent.
    //
    // Every way in is closed: the name of a text parser, an alias of it, the
    // module that holds it imported as a whole, the same module imported at
    // run time, a destructuring of it and a reference handed on.
    const violations = [];
    for (const file of pipelineFiles(PIPELINE)) {
      // `findings.ts` is where the text parsers are defined and where the
      // other suites call them; the rule is about the stages.
      if (file === FINDINGS) continue;
      violations.push(...boundary.violationsIn(sourceOf(file)));
    }
    expect(
      violations,
      violations
        .map(
          (violation) =>
            `${violation.file}:${violation.line}: ${violation.kind} of \`${violation.name}\``,
        )
        .join('\n'),
    ).toEqual([]);
  });

  it('sees every way into a text parser', () => {
    // The guard is only as good as the ways it can see. Each fixture is a way
    // into a tolerant parser, and each one has to be caught — with the parser
    // it reaches and the line it reaches it at, and with nothing else.
    //
    // The way into the parser is not asserted: how the analysis walks the
    // syntax is its own business, the contract is the parser and the place.
    const every = (line: number): Array<[string, number]> =>
      TEXT_PARSERS.map((name): [string, number] => [name, line]);
    const cases: Array<{ file: string; violations: Array<[string, number]> }> = [
      {
        file: 'named-import.ts',
        violations: [
          ['parseVerdicts', 2],
          ['parseVerdicts', 4],
        ],
      },
      {
        file: 'aliased-import.ts',
        violations: [
          ['parseVerdicts', 2],
          ['parseVerdicts', 4],
        ],
      },
      { file: 'namespace-import.ts', violations: [['parseVerdicts', 4]] },
      { file: 'dynamic-import.ts', violations: [['parseVerdicts', 4]] },
      {
        file: 'destructured-dynamic.ts',
        violations: [
          ['parseVerdicts', 2],
          ['parseVerdicts', 4],
        ],
      },
      {
        file: 'destructured-alias.ts',
        violations: [
          ['parseVerdicts', 3],
          ['parseVerdicts', 5],
        ],
      },
      { file: 'element-access.ts', violations: [['parseVerdicts', 4]] },
      { file: 're-export.ts', violations: [['parseVerdicts', 2]] },
      { file: 'export-star.ts', violations: every(2) },
      { file: 'export-namespace.ts', violations: every(2) },
      // The namespace of the module of the parsers, handed on whole: the
      // consumer of it reaches every parser of the module.
      { file: 'export-namespace-object.ts', violations: every(4) },
      { file: 'export-namespace-dynamic.ts', violations: every(4) },
      {
        file: 'import-equals.cts',
        violations: [...every(2), ['parseVerdicts', 4]],
      },
      { file: 'require-call.ts', violations: every(2) },
      { file: 'require-alias.ts', violations: every(3) },
      { file: 'create-require.ts', violations: every(5) },
      {
        file: 'handed-on.ts',
        violations: [
          ['parseVerdicts', 3],
          ['parseVerdicts', 5],
        ],
      },
      {
        // The method of a function is not the function: the parser is the
        // object on the left of the dot, and it is caught there.
        file: 'method-property.ts',
        violations: [
          ['parseVerdicts', 2],
          ['parseVerdicts', 4],
          ['parseVerdicts', 5],
          ['parseVerdicts', 6],
        ],
      },
      {
        file: 'method-call.ts',
        violations: [
          ['parseVerdicts', 2],
          ['parseVerdicts', 4],
          ['parseVerdicts', 5],
          ['parseVerdicts', 6],
        ],
      },
      // The module that re-exports a parser is a way in as well.
      { file: 'barrel.ts', violations: [['parseVerdicts', 2]] },
      { file: 'require-barrel.ts', violations: [['parseVerdicts', 5]] },
      // The loaders of Node are the loaders of Node: the `require` of the
      // module of Node, and the factory of Node stored in a local name.
      { file: 'module-require.ts', violations: [['parseVerdicts', 2]] },
      // The module of Node in a local name is the module of Node: the type
      // of the name is the type of Node, and the name is of the project.
      { file: 'module-require-alias.ts', violations: [['parseVerdicts', 3]] },
      // The member of the module of Node in the two spellings of it:
      // `module['require'](...)`, with and without a local name for the
      // module, and the loader of Node bound to the module.
      { file: 'module-require-element.ts', violations: [['parseVerdicts', 2]] },
      { file: 'module-require-element-alias.ts', violations: [['parseVerdicts', 3]] },
      { file: 'module-require-bind.ts', violations: [['parseVerdicts', 3]] },
      // The loader of the module of Node, taken out of it: as a name, as a
      // computed property and as a destructuring (with and without an alias).
      { file: 'module-require-method.ts', violations: [['parseVerdicts', 3]] },
      { file: 'module-require-method-element.ts', violations: [['parseVerdicts', 3]] },
      { file: 'module-require-destructured.ts', violations: [['parseVerdicts', 3]] },
      { file: 'module-require-destructured-alias.ts', violations: [['parseVerdicts', 3]] },
      // The shorthand property: the name of the property is the value of
      // it, so the parser is handed on.
      {
        file: 'shorthand-property.ts',
        violations: [
          ['parseVerdicts', 2],
          ['parseVerdicts', 4],
        ],
      },
      {
        file: 'shorthand-property-export.ts',
        violations: [
          ['parseVerdicts', 2],
          ['parseVerdicts', 4],
        ],
      },
      { file: 'create-require-alias.ts', violations: [['parseVerdicts', 6]] },
      // The factory of Node is the factory of Node however it is taken out of
      // the module of Node: by a destructuring of a dynamic import, by a
      // destructuring of the loader of Node, and by a local name that stands
      // for the destructured factory.
      { file: 'create-require-destructured.ts', violations: every(5) },
      { file: 'create-require-destructured-alias.ts', violations: every(7) },
      { file: 'create-require-destructured-require.ts', violations: every(6) },
      { file: 'create-require-destructured-namespace.ts', violations: every(8) },
      // Two uses of the parser on one line are two uses: the reader of the file
      // has two places to fix.
      {
        file: 'two-uses-one-line.ts',
        violations: [
          ['parseVerdicts', 2],
          ['parseVerdicts', 4],
          ['parseVerdicts', 4],
        ],
      },
    ];
    for (const { file, violations: expected } of cases) {
      const source = sourceOf(path.join(FIXTURES, file));
      const violations = boundary.violationsIn(source);
      // The violation names the file it is in: a reader has to be able to
      // find the line without searching for it.
      for (const violation of violations) {
        expect(violation.file, file).toBe(path.relative(ROOT, path.join(FIXTURES, file)));
      }
      const found = violations.map((violation) => `${violation.name}:${violation.line}`).sort();
      const want = expected.map(([name, line]) => `${name}:${line}`).sort();
      expect(found, file).toEqual(want);
      // One use, one diagnostic: the reader of the file has one place to fix.
      // The use is the place of it — two uses on one line are two uses, and
      // they are two diagnostics.
      const places = violations.map((violation) => `${violation.name}:${violation.position}`);
      expect(new Set(places).size, `${file}: one diagnostic per use`).toBe(places.length);
    }
    // Every fixture is a case: a fixture that is in no list is a way in that
    // nobody proved, and a way in that nobody proved is a way in that nobody
    // closed.
    const covered = [...cases.map(({ file }) => file), ...ALLOWED].sort();
    expect(fixtures.map((file) => path.basename(file)).sort(), 'every fixture is a case').toEqual(
      covered,
    );
  });

  it('lets the allowed ways through', () => {
    // The ways that are not a bypass: the public facade of the structured
    // parsers, a function of the project that happens to be named `require`,
    // a loader of the project declared in a declaration file of its own, and
    // a module of the project that offers no tolerant parser.
    for (const file of ALLOWED) {
      expect(boundary.violationsIn(sourceOf(path.join(FIXTURES, file))), file).toEqual([]);
    }
  });

  it('imports the structured module by name, and only from it', () => {
    // The one import of the review pipeline that reaches a parser: a second
    // path to the same function would be a second rule to keep.
    const review = sourceOf(path.join(PIPELINE, 'review.ts'));
    const imports = review.statements.filter(ts.isImportDeclaration);
    // The facade, and the module it really is: the import is resolved, not
    // read as a string.
    const facade = imports.filter(
      (statement) =>
        ts.isStringLiteralLike(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === './parsing/structured.js',
    );
    expect(facade.length, 'the import of the facade').toBe(1);
    const module = checker.getSymbolAtLocation(facade[0].moduleSpecifier);
    expect(module, 'the module of the facade').toBeDefined();
    expect(
      path.resolve(module?.declarations?.[0]?.getSourceFile().fileName ?? ''),
      'the facade is the structured module',
    ).toBe(FACADE);
    // The facade is the only module that offers the readers: another path to
    // them would be a second rule to keep.
    const readers = [
      'parseStructuredFindings',
      'parseStructuredDecisions',
      'parseStructuredVerdicts',
      'parseStructuredAssessment',
    ];
    const paths: string[] = [];
    for (const statement of imports) {
      const specifier = statement.moduleSpecifier;
      if (!ts.isStringLiteralLike(specifier)) continue;
      const symbol = checker.getSymbolAtLocation(specifier);
      if (!symbol) continue;
      const offers = checker
        .getExportsOfModule(symbol)
        .some((exported) => readers.includes(exported.getName()));
      if (offers) paths.push(specifier.text);
    }
    expect(paths, 'the readers of the pipeline come from the facade').toEqual([
      './parsing/structured.js',
    ]);

    // The readers the pipeline calls are the ones it imports: the symbol of
    // the call is the symbol of the import, alias resolved.
    const wanted = ['parseStructuredFindings', 'parseStructuredVerdicts'];
    const bindings = facade[0].importClause?.namedBindings;
    const imported = new Map<string, ts.Symbol>();
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        const symbol = boundary.symbolOf(element.name);
        if (symbol) imported.set(element.name.text, symbol);
      }
    }
    for (const name of wanted) {
      expect(imported.has(name), `the import of \`${name}\``).toBe(true);
    }
    const called = new Map<string, ts.Symbol>();
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const symbol = boundary.symbolOf(node.expression);
        if (symbol) called.set(node.expression.text, symbol);
      }
      ts.forEachChild(node, visit);
    };
    visit(review);
    for (const name of wanted) {
      expect(called.has(name), `the call of \`${name}\``).toBe(true);
      // The symbol is the identity of the reader: the call and the import are
      // the same function, whatever the alias is.
      expect(called.get(name), `the call of \`${name}\` is the imported reader`).toBe(
        imported.get(name),
      );
    }
  });
});
