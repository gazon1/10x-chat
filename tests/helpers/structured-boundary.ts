import { readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/**
 * The analysis of the boundary between the structured side of a review and the
 * tolerant one.
 *
 * The rule is read out of the syntax of the sources with the compiler of the
 * project: a search of the text of a file cannot see an alias, a namespace or
 * a dynamic import, and the bypass it lets through is the bypass the rule
 * exists to close. What the rule asks about is the IDENTITY of a symbol —
 * what a name stands for, not how it is spelled — so every way to a parser
 * ends at the same declaration, and it is caught there.
 *
 * This is the analysis and nothing else: the rule, the fixtures and the
 * assertions live in the test that uses it. The analysis knows the four
 * tolerant parsers and where they are written, and it knows nothing else about
 * the project.
 */

/** The names of the parsers that read a hand-written answer. */
export const TEXT_PARSERS = [
  'parseReviewerFindings',
  'parseReviewerDecisions',
  'parseVerdicts',
  'parseImprovementRecommendations',
] as const;

/** A use of a tolerant parser that the boundary does not allow. */
export type Violation = {
  file: string;
  line: number;
  /** The place of the use in the file — two uses on one line are two uses. */
  position: number;
  name: string;
  kind: string;
};

/** A tolerant parser the boundary does not allow, and where it is written. */
export type ForbiddenParser = { name: string; file: string };

/** The analysis of the boundary of a project. */
export type Boundary = {
  /** The root of the project. */
  readonly root: string;
  /** The configuration of the compiler, as it was read. */
  readonly configFile: ReturnType<typeof ts.readConfigFile>;
  /** The configuration of the project, as the compiler read it. */
  readonly parsed: ts.ParsedCommandLine;
  /** The program the analysis reads. */
  readonly program: ts.Program;
  /** The checker of the program. */
  readonly checker: ts.TypeChecker;
  /** The tolerant parsers the boundary does not allow. */
  readonly parsers: readonly ForbiddenParser[];
  /** The symbol of a node, with the aliases resolved. */
  symbolOf(node: ts.Node): ts.Symbol | undefined;
  /** Every use of a tolerant parser in a file. */
  violationsIn(file: ts.SourceFile): Violation[];
};

/**
 * The analysis of the boundary of a project.
 *
 * The program is the program of the project, with the files of the analysis
 * added to it: the fixtures live outside the `rootDir` of the project (`src`),
 * so the options say so. Nothing is emitted here — the program is read for
 * its symbols and its types, and never for an output.
 */
export function analyzeBoundary(root: string, extraFiles: readonly string[] = []): Boundary {
  /* The program of the project: its configuration, the program, the checker. */
  const configFile = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, root);
  const program = ts.createProgram({
    rootNames: [...parsed.fileNames, ...extraFiles],
    options: { ...parsed.options, rootDir: root },
  });
  const checker = program.getTypeChecker();

  /** The module that defines the tolerant parsers. */
  const findings = path.join(root, 'src', 'pipeline', 'findings.ts');

  /* The analysis of the boundary: the parsers, the loaders of Node, the walk. */

  /**
   * The declaration files of the types of Node.
   *
   * The loader of Node is proved by its origin: a `require` of the project, a
   * loader of a user and a loader of a package are not the loader of Node,
   * even when they are declared in a declaration file. The types of Node are
   * the files that declare the modules of Node.
   */
  const nodeTypes = new Set(
    program
      .getSourceFiles()
      .filter((file) =>
        file.statements.some(
          (statement) =>
            ts.isModuleDeclaration(statement) &&
            ts.isStringLiteral(statement.name) &&
            (statement.name.text === 'node:module' || statement.name.text === 'module'),
        ),
      )
      .map((file) => file.fileName),
  );

  /**
   * The modules of Node that hold the factory of the loader — `node:module`
   * and `module`.
   *
   * The names are read out of the types of Node: a module of the project that
   * is called the same is not the module of Node, and the guard proves the
   * origin of the factory instead of spelling it.
   */
  const nodeModules = new Set<string>();
  for (const file of program.getSourceFiles()) {
    if (!nodeTypes.has(file.fileName)) continue;
    for (const statement of file.statements) {
      if (!ts.isModuleDeclaration(statement) || !ts.isStringLiteral(statement.name)) continue;
      const name = statement.name.text;
      if (name === 'node:module' || name === 'module') nodeModules.add(name);
    }
  }

  /**
   * The symbol a name stands for, with the aliases resolved.
   *
   * An alias, a namespace and a dynamic import all end at the same symbol,
   * and that is the thing the rule is about: the identity of a symbol is the
   * parser itself, whatever the way to it. The compiler knows that identity,
   * so it is the compiler that is asked — the symbols are compared as they
   * are. An alias of an alias is resolved as far as it goes.
   */
  function resolved(symbol: ts.Symbol): ts.Symbol | undefined {
    let current = symbol;
    const seen = new Set<ts.Symbol>();
    while (current.flags & ts.SymbolFlags.Alias) {
      if (seen.has(current)) return undefined;
      seen.add(current);
      try {
        current = checker.getAliasedSymbol(current);
      } catch {
        return undefined;
      }
    }
    return current;
  }

  /** The symbol of a node, with the aliases resolved to what they stand for. */
  function symbolOf(node: ts.Node): ts.Symbol | undefined {
    const symbol = checker.getSymbolAtLocation(node);
    return symbol ? resolved(symbol) : undefined;
  }

  /** The declaration of a symbol: the place where it is written. */
  function declarationOf(symbol: ts.Symbol | undefined): ts.Declaration | undefined {
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  }

  /** The exports of the module of the parsers, by the name they are exported under. */
  const findingsFile = program.getSourceFile(findings);
  const findingsModule = findingsFile && checker.getSymbolAtLocation(findingsFile);
  const findingsExports = new Map(
    (findingsModule ? checker.getExportsOfModule(findingsModule) : []).map((symbol) => [
      symbol.getName(),
      symbol,
    ]),
  );

  /**
   * The declarations of the tolerant parsers — the rule itself.
   *
   * A parser that cannot be found is a rule that does not hold, and a rule
   * that does not hold must fail loudly: a missing export throws here, so the
   * guard cannot silently lose one of its parsers and keep reporting a
   * success.
   */
  const forbidden = new Map<ts.Symbol, string>();
  const parsers: ForbiddenParser[] = [];
  for (const name of TEXT_PARSERS) {
    const symbol = findingsExports.get(name);
    if (!symbol) throw new Error(`the module of the parsers does not export \`${name}\``);
    const target = resolved(symbol);
    if (!target) throw new Error(`the symbol of \`${name}\` did not resolve to a declaration`);
    forbidden.set(target, name);
    parsers.push({
      name,
      file: path.resolve(declarationOf(target)?.getSourceFile().fileName ?? ''),
    });
  }

  /** The name of the tolerant parser a symbol stands for, if it stands for one. */
  function forbiddenOf(symbol: ts.Symbol | undefined): string | undefined {
    if (!symbol) return undefined;
    const direct = forbidden.get(symbol);
    if (direct) return direct;
    const target = resolved(symbol);
    return target ? forbidden.get(target) : undefined;
  }

  /**
   * The tolerant parser a node reaches, if it reaches one.
   *
   * The symbol of the node is the first answer: an import, an alias and a
   * property access all carry the symbol of the parser they name. A
   * destructured binding is the one that does not: the local is a new symbol,
   * and the TYPE of it is what still stands for the parser.
   */
  function forbiddenName(node: ts.Node): string | undefined {
    const bySymbol = forbiddenOf(symbolOf(node));
    if (bySymbol) return bySymbol;
    const type = checker.getTypeAtLocation(node);
    return forbiddenOf(type.symbol) ?? forbiddenOf(type.aliasSymbol);
  }

  /**
   * The parsers a namespace offers, when it is the namespace of a module.
   *
   * A namespace of a module is the module itself: `import * as findings` and
   * `const findings = await import('...')` hold the module, and the parsers it
   * exports are the parsers of the module. Handing such a namespace on hands
   * the parsers on. An object of the project is not a namespace of a module
   * and offers nothing.
   */
  function forbiddenThroughNamespace(type: ts.Type): string[] {
    const symbol = type.symbol ?? type.aliasSymbol;
    if (!symbol) return [];
    const module = resolved(symbol);
    if (!module || !(module.flags & ts.SymbolFlags.ValueModule)) return [];
    const names = new Set<string>();
    for (const exported of checker.getExportsOfModule(module)) {
      const name = forbiddenOf(exported);
      if (name) names.add(name);
    }
    return [...names];
  }

  /** `import('...')`, with or without the await. */
  function isImportCall(node: ts.Node): boolean {
    if (ts.isAwaitExpression(node)) return isImportCall(node.expression);
    return ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
  }

  /**
   * How a file got to a parser.
   *
   * The kind is what a reader has to fix, so it names the way: a namespace of
   * the module, the module imported at run time, or a plain access. The way is
   * read out of the symbol of the object, never out of the name it is spelled.
   */
  function accessKind(object: ts.Expression): string {
    const symbol = checker.getSymbolAtLocation(object);
    const declaration = declarationOf(symbol);
    if (declaration && ts.isNamespaceImport(declaration)) return 'namespace access';
    if (declaration && ts.isImportEqualsDeclaration(declaration)) return 'require access';
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer &&
      isImportCall(declaration.initializer)
    ) {
      return 'dynamic import access';
    }
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) return 'module access';
    return 'access';
  }

  /** Whether the declarations of a symbol are the ones of the types of Node. */
  function isOfNode(symbol: ts.Symbol): boolean {
    const declarations = symbol.declarations ?? [];
    if (declarations.length === 0) return false;
    return declarations.every((declaration) => nodeTypes.has(declaration.getSourceFile().fileName));
  }

  /**
   * Whether a type is a type of Node.
   *
   * The object of `module.require(...)` is proved by its type and not by the
   * symbol of the name it is written with: a local name that holds the module
   * of Node (`const currentModule = module`) has a type of Node, and the symbol
   * of that name is a symbol of the project.
   */
  function isTypeOfNode(type: ts.Type): boolean {
    for (const symbol of [type.aliasSymbol, type.symbol]) {
      if (!symbol) continue;
      const declarations = symbol.declarations ?? [];
      if (declarations.length === 0) continue;
      if (
        declarations.every((declaration) => nodeTypes.has(declaration.getSourceFile().fileName))
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * The factory of a loader of Node, that a symbol stands for.
   *
   * The factory is `createRequire` of Node, and every local name that stands
   * for it (`const makeRequire = createRequire`). A `createRequire` of the
   * project is not the factory of Node, and it builds nothing of Node.
   */
  function isCreateRequireOfNode(symbol: ts.Symbol, seen = new Set<ts.Symbol>()): boolean {
    const target = resolved(symbol);
    if (!target || seen.has(target)) return false;
    seen.add(target);
    if (isOfNode(target)) return target.getName() === 'createRequire';
    const declaration = declarationOf(target);
    if (!declaration) return false;
    // A factory that is taken out of the module of Node:
    // `const { createRequire } = await import('node:module')`.
    if (ts.isBindingElement(declaration)) return isDestructuredFactoryOfNode(declaration);
    // A local name that stands for it: `const makeRequire = createRequire`.
    if (!ts.isVariableDeclaration(declaration) || !declaration.initializer) return false;
    if (!ts.isIdentifier(declaration.initializer)) return false;
    const next = checker.getSymbolAtLocation(declaration.initializer);
    return next ? isCreateRequireOfNode(next, seen) : false;
  }

  /**
   * The factory of Node that a destructuring takes out of the module of Node.
   *
   * `const { createRequire } = await import('node:module')` and
   * `const { createRequire } = require('node:module')` are the factory of Node:
   * the object they take it out of is the module of Node, and the property is
   * the factory. A `createRequire` of the project is not the factory of Node,
   * and it is not taken out of the module of Node either.
   */
  function isDestructuredFactoryOfNode(element: ts.BindingElement): boolean {
    const property = element.propertyName ?? element.name;
    if (!ts.isIdentifier(property) || property.text !== 'createRequire') return false;
    const pattern = element.parent;
    if (!ts.isObjectBindingPattern(pattern)) return false;
    const declaration = pattern.parent;
    if (!ts.isVariableDeclaration(declaration) || !declaration.initializer) return false;
    return isModuleOfNode(declaration.initializer);
  }

  /**
   * Whether an expression is the module of Node.
   *
   * The module of Node is taken in three ways the guard reads: at run time
   * (`await import('node:module')`), with the loader of Node
   * (`require('node:module')`) and as a namespace
   * (`import * as node from 'node:module'`). In every way it is the module of
   * Node — the factory is an export of it — and not a module of the project
   * that is called the same.
   */
  function isModuleOfNode(expression: ts.Expression): boolean {
    // `await import('node:module')` — the factory is an export of the module.
    const call = ts.isAwaitExpression(expression) ? expression.expression : expression;
    if (ts.isCallExpression(call) && call.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const type = checker.getAwaitedType(checker.getTypeAtLocation(call));
      const property = checker.getPropertyOfType(type, 'createRequire');
      return property ? isOfNode(property) : false;
    }
    // `require('node:module')` — the loader of Node loads the module of Node.
    if (ts.isCallExpression(expression) && nodeRequire(expression)) {
      const argument = expression.arguments[0];
      const specifier = argument && ts.isStringLiteralLike(argument) ? argument.text : undefined;
      return specifier !== undefined && nodeModules.has(specifier);
    }
    // `import * as node from 'node:module'` — the namespace of the module.
    if (ts.isIdentifier(expression)) {
      const symbol = resolved(checker.getSymbolAtLocation(expression));
      if (!symbol || !isOfNode(symbol)) return false;
      return checker
        .getExportsOfModule(symbol)
        .some((exported) => exported.getName() === 'createRequire');
    }
    return false;
  }

  /**
   * The loader of Node a symbol stands for, if it stands for one.
   *
   * The loader is the ambient `require` of Node, a local name that stands for
   * it (`const load = require`), or the loader that Node builds
   * (`const require = createRequire(import.meta.url)`). The chain is followed
   * until it ends at one of them — and until it ends at something the guard
   * does not read. The name is never what makes a loader: a function of the
   * project that happens to be called `require` loads nothing of Node.
   */
  function nodeLoader(symbol: ts.Symbol, seen = new Set<ts.Symbol>()): ts.Symbol | undefined {
    const target = resolved(symbol);
    if (!target || seen.has(target)) return undefined; // a chain that loops on itself
    seen.add(target);
    // The ambient loader of Node.
    if (isOfNode(target) && target.getName() === 'require') return target;
    // A local name that stands for it: `const load = require`.
    const declaration = declarationOf(target);
    // The loader of the module of Node, taken out of it: `const { require } =
    // module` and `const { require: load } = module`.
    if (declaration && ts.isBindingElement(declaration)) {
      return isDestructuredRequireOfNode(declaration) ? target : undefined;
    }
    if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer) {
      return undefined;
    }
    const initializer = declaration.initializer;
    if (ts.isIdentifier(initializer)) {
      const next = checker.getSymbolAtLocation(initializer);
      return next ? nodeLoader(next, seen) : undefined;
    }
    // The loader of the module of Node, kept in a name:
    // `const load = module.require` and `const load = module['require']`.
    if (ts.isPropertyAccessExpression(initializer) || ts.isElementAccessExpression(initializer)) {
      return nodeRequireMember(initializer) ? target : undefined;
    }
    // The loader that Node builds: `const require = createRequire(import.meta.url)`.
    if (ts.isCallExpression(initializer)) {
      const callee = checker.getSymbolAtLocation(initializer.expression);
      if (callee && isCreateRequireOfNode(callee)) return target;
      // The loader of the module of Node, bound to the module:
      // `const load = module.require.bind(module)`.
      return nodeRequireBound(initializer) ? target : undefined;
    }
    return undefined;
  }

  /**
   * The loader of the module of Node, that a destructuring takes out of it.
   *
   * `const { require } = module` and `const { require: load } = module` take
   * the loader of the module of Node out of it: the object is the module of
   * Node — proved by its type — and the property is the loader of Node. A
   * `require` of the project, taken out of an object of the project, is not
   * the loader of Node.
   */
  function isDestructuredRequireOfNode(element: ts.BindingElement): boolean {
    const property = element.propertyName ?? element.name;
    if (!ts.isIdentifier(property) || property.text !== 'require') return false;
    const pattern = element.parent;
    if (!ts.isObjectBindingPattern(pattern)) return false;
    const declaration = pattern.parent;
    if (!ts.isVariableDeclaration(declaration) || !declaration.initializer) return false;
    const type = checker.getTypeAtLocation(declaration.initializer);
    if (!isTypeOfNode(type)) return false;
    const member = checker.getPropertyOfType(type, 'require');
    return member ? isOfNode(member) : false;
  }

  /**
   * The loader of Node a call reaches.
   *
   * A call loads a module of Node when it calls the loader of Node: the
   * ambient `require` and the names that stand for it, the loader that
   * `createRequire` builds, or the `require` of the module of Node. The way
   * is read out of the symbols of the call, never out of the name it is
   * spelled: a `require` of the project is not the loader of Node.
   */
  function nodeRequire(call: ts.CallExpression): ts.Symbol | undefined {
    const expression = call.expression;
    // `require(...)` — a name that stands for the loader.
    if (ts.isIdentifier(expression)) {
      const symbol = checker.getSymbolAtLocation(expression);
      return symbol ? nodeLoader(symbol) : undefined;
    }
    // `module.require(...)` and `module['require'](...)` — the loader of the
    // module of Node.
    if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
      return nodeRequireMember(expression);
    }
    return undefined;
  }

  /**
   * The `require` of the module of Node, that an expression reaches.
   *
   * The member is read in the two spellings of it: `module.require` and
   * `module['require']`. The method is proved by its origin — the files that
   * declare the modules of Node — and the object by its type: the module of
   * Node in a local name is the module of Node, whatever the symbol of that
   * name is. A `require` of the project is not the one of Node.
   */
  function nodeRequireMember(expression: ts.Expression): ts.Symbol | undefined {
    if (ts.isPropertyAccessExpression(expression)) {
      const method = checker.getSymbolAtLocation(expression.name);
      if (!method || method.getName() !== 'require') return undefined;
      if (!isOfNode(method)) return undefined;
      if (!isTypeOfNode(checker.getTypeAtLocation(expression.expression))) return undefined;
      return method;
    }
    if (ts.isElementAccessExpression(expression)) {
      const argument = expression.argumentExpression;
      if (!argument || !ts.isStringLiteralLike(argument) || argument.text !== 'require') {
        return undefined;
      }
      const method = checker.getSymbolAtLocation(argument);
      if (!method || method.getName() !== 'require') return undefined;
      if (!isOfNode(method)) return undefined;
      if (!isTypeOfNode(checker.getTypeAtLocation(expression.expression))) return undefined;
      return method;
    }
    return undefined;
  }

  /**
   * The loader of the module of Node, bound to the module.
   *
   * `module.require.bind(module)` is the loader of Node, kept in a name: the
   * method is the one of Node and it is bound to the module of Node. The
   * `bind` of a loader of the project binds nothing of Node.
   */
  function nodeRequireBound(call: ts.CallExpression): ts.Symbol | undefined {
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'bind') return undefined;
    const method = nodeRequireMember(callee.expression);
    if (!method) return undefined;
    const argument = call.arguments[0];
    if (!argument) return undefined;
    return isTypeOfNode(checker.getTypeAtLocation(argument)) ? method : undefined;
  }

  /** The specifier of a `require(...)` call. */
  function requireSpecifier(call: ts.CallExpression): string | undefined {
    if (!nodeRequire(call)) return undefined;
    const argument = call.arguments[0];
    return argument && ts.isStringLiteralLike(argument) ? argument.text : undefined;
  }

  /**
   * The tolerant parsers a module offers, by the exports of the module.
   *
   * The module is asked what it exports, not what it is called: the module of
   * the parsers is the module that exports them, and so is a module that
   * re-exports one of them. A module that offers none of them is not a way in.
   *
   * Only a literal specifier is resolved: a specifier that is computed is not
   * a way in the analysis reads, and the analysis does not claim it is.
   */
  function forbiddenThroughModule(file: ts.SourceFile, specifier: string): string[] {
    const module = ts.resolveModuleName(
      specifier,
      file.fileName,
      parsed.options,
      ts.sys,
    ).resolvedModule;
    if (!module) return [];
    const source = program.getSourceFile(module.resolvedFileName);
    if (!source) return [];
    const symbol = checker.getSymbolAtLocation(source);
    if (!symbol) return [];
    const names = new Set<string>();
    for (const exported of checker.getExportsOfModule(symbol)) {
      const name = forbiddenOf(exported);
      if (name) names.add(name);
    }
    return [...names];
  }

  /** The identifier is the name of something, not a use of it. */
  function isDeclarationName(node: ts.Identifier): boolean {
    const parent = node.parent as ts.Node & { name?: ts.Node };
    // The name of a property is not a use of the property: `findings.parseVerdicts`
    // names the property, and the object on the left is the use.
    if (parent.name === node) return true;
    return (
      ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isBindingElement(parent)
    );
  }

  /**
   * Every use of a tolerant parser in a file.
   *
   * The compiler is asked what a name stands for, so an alias, a namespace, a
   * dynamic import, a destructuring and a re-export are the same parser as the
   * name that declares it. Every use is reported once: the use of a symbol is
   * the place where it is used, not every node the walk went through.
   */
  function violationsIn(file: ts.SourceFile): Violation[] {
    const violations: Violation[] = [];
    const relative = path.relative(root, file.fileName);

    /** The line of a node, as a reader of the file counts them. */
    const lineOf = (node: ts.Node): number =>
      file.getLineAndCharacterOfPosition(node.getStart()).line + 1;

    const report = (node: ts.Node, kind: string): void => {
      const name = forbiddenName(node);
      if (name) {
        violations.push({
          file: relative,
          line: lineOf(node),
          position: node.getStart(),
          name,
          kind,
        });
      }
    };

    /** The parsers a module offers, whole: every one of them is reachable. */
    const reportTheModule = (node: ts.Node, names: readonly string[], kind = 'require'): void => {
      for (const name of names) {
        violations.push({
          file: relative,
          line: lineOf(node),
          position: node.getStart(),
          name,
          kind,
        });
      }
    };

    const visit = (node: ts.Node): void => {
      if (ts.isImportSpecifier(node)) {
        // `import { parseVerdicts }` and `import { parseVerdicts as scrape }`.
        report(node.name, node.propertyName ? 'aliased import' : 'import');
      } else if (ts.isExportSpecifier(node)) {
        report(node.name, 'export');
        // The whole module, handed on: `export { findings }`, where the name is
        // a namespace of the module of the parsers.
        reportTheModule(
          node.name,
          forbiddenThroughNamespace(checker.getTypeAtLocation(node.name)),
          'export namespace',
        );
      } else if (ts.isBindingElement(node)) {
        // `const { parseVerdicts } = module` — the binding keeps the parser.
        report(node, 'destructuring');
      } else if (ts.isPropertyAccessExpression(node)) {
        // `module.parseVerdicts` — the parser, and the way to it.
        report(node.name, accessKind(node.expression));
      } else if (ts.isElementAccessExpression(node)) {
        // `module['parseVerdicts']` — the same parser, spelled as a string.
        report(node, 'element access');
      } else if (ts.isShorthandPropertyAssignment(node)) {
        // `{ parseVerdicts }` — the name of the property is the value of it:
        // the parser is handed on, and the key is not a mere name.
        report(node.name, 'shorthand property');
      } else if (ts.isIdentifier(node)) {
        // The use of a name: a call, a value handed on, a method of the parser.
        if (!isDeclarationName(node)) report(node, 'reference');
      } else if (ts.isExportDeclaration(node)) {
        const clause = node.exportClause;
        // `export * from '...'` and `export * as module from '...'`.
        if (node.moduleSpecifier && !(clause && ts.isNamedExports(clause))) {
          const module = checker.getSymbolAtLocation(node.moduleSpecifier);
          for (const symbol of module ? checker.getExportsOfModule(module) : []) {
            const name = forbiddenOf(symbol);
            if (name) {
              violations.push({
                file: relative,
                line: lineOf(node.moduleSpecifier),
                position: node.moduleSpecifier.getStart(),
                name,
                kind: clause ? 'export namespace' : 'export *',
              });
            }
          }
        }
      } else if (ts.isImportEqualsDeclaration(node)) {
        // `import module = require('...')` — the module, whole.
        const reference = node.moduleReference;
        const specifier =
          ts.isExternalModuleReference(reference) && ts.isStringLiteralLike(reference.expression)
            ? reference.expression.text
            : undefined;
        if (specifier) reportTheModule(node, forbiddenThroughModule(file, specifier));
      } else if (ts.isCallExpression(node)) {
        // `const module = require('...')` — the module, whole, and untyped.
        const specifier = requireSpecifier(node);
        if (specifier) reportTheModule(node, forbiddenThroughModule(file, specifier));
      }
      ts.forEachChild(node, visit);
    };

    visit(file);
    // The same use, seen twice, is one use: the reader of the file has one
    // place to fix. The use is the PLACE of it, not the line: two uses of the
    // parser on one line are two uses, and the reader has two places to fix.
    const seen = new Set<string>();
    return violations.filter((violation) => {
      const key = `${violation.position}:${violation.name}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  return { root, configFile, parsed, program, checker, parsers, symbolOf, violationsIn };
}

/* The support of the test: the files it reads and the diagnostics it shows. */

/**
 * Every file of the pipeline, on the disk: the scope of the boundary.
 *
 * The extensions are the ones TypeScript compiles: a file of the pipeline
 * that the configuration of the project does not compile is a file the
 * guard does not read, and the test that watches the scope says so.
 */
export function pipelineFiles(pipeline: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|tsx|cts|mts)$/.test(entry.name)) files.push(file);
    }
  };
  walk(pipeline);
  return files.sort();
}

/** Every fixture of a folder: the files the analysis reads besides the project. */
export function fixtureFiles(fixtures: string): string[] {
  return readdirSync(fixtures)
    .filter((name) => /\.(ts|cts|mts)$/.test(name))
    .map((name) => path.join(fixtures, name));
}

/** The diagnostics of the compiler, as one line each. */
export function diagnosticsOf(root: string, diagnostics: readonly ts.Diagnostic[]): string[] {
  return diagnostics.map((diagnostic) => {
    const where = diagnostic.file ? `${path.relative(root, diagnostic.file.fileName)}: ` : '';
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ');
    return `${where}${message} (TS${diagnostic.code})`;
  });
}
