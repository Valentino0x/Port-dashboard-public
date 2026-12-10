/**
 * The 'generic' profile for accounts whose flow format isn't modelled (or
 * that post news, not flow): tweets are classified and their $TICKER
 * cashtags collected, and no line is read as flow. Switching a source to a
 * real profile later and re-parsing backfills its flow rows.
 */
import { classify } from './classify';
import { ParserProfile } from './types';

export const genericProfile: ParserProfile = {
  name: 'generic',
  classify,
  extractFlows() {
    return [];
  },
};
