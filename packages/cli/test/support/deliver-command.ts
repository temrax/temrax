// The delivery the way the program runs it: as one command, which remembers what it has read.
import { inCommand } from '@temrax/core';
import * as product from '../../src/deliver.ts';

export const deliverProject: typeof product.deliverProject = (...given) =>
  inCommand(() => product.deliverProject(...given));
