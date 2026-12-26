const invokedName = process.argv[1]?.split(/[\\/]/).pop();
export const cliName = invokedName === "timeplus-ts" || invokedName === "timeplus-typescript"
  ? invokedName
  : "timeplus";
