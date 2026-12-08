// The declaration of a loader of the project: it loads nothing of Node.
export declare function require(specifier: string): string;

// The declaration of a factory of loaders of the project: not of Node.
export declare function createRequire(url: string): (specifier: string) => string;

// The declaration of an object of the project that holds a loader.
export declare const loader: { require(specifier: string): string };
