/** GitHub's scale-set listener decides how many runners run. Which worker
 * starts one is `workerPlacement` (`src/cli/worker-placement.ts`), called
 * from `hostRunner` in `runner-scale.ts`. There is no second balancer here.
 */
export {};
