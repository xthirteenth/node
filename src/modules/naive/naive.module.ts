import { Global, Module } from '@nestjs/common';

import { NaiveService } from './naive.service';
@Global()
@Module({ providers: [NaiveService], exports: [NaiveService] })
export class NaiveModule {}
