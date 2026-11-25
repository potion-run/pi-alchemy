import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

/**
 * Writes a function atom and resolves with its first settled result. The
 * subscription is installed before the write so a result that settles
 * immediately is still observed.
 */
export const settledAtom = <Arg, A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.AtomResultFn<Arg, A, E>,
  input: Arg,
): Promise<A> =>
  new Promise((resolve, reject) => {
    let unsubscribe = () => {};

    const settle = (result: AsyncResult.AsyncResult<A, E>) => {
      if (result.waiting || AsyncResult.isInitial(result)) return false;

      unsubscribe();

      if (AsyncResult.isSuccess(result)) {
        resolve(result.value);
      } else if (AsyncResult.isFailure(result)) {
        reject(Cause.squash(result.cause));
      }

      return true;
    };

    unsubscribe = registry.subscribe(atom, settle);

    registry.set(atom, input);
  });
