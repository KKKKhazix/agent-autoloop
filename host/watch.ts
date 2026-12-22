// A directory watcher may know something changed without being able to name the file.
export const changedFile = (file: string | null, expected: string) => file === null || file === expected;
