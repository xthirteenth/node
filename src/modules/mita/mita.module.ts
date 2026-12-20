import { Global, Module } from '@nestjs/common';

import { MitaService } from './mita.service';

@Global()
@Module({
    providers: [MitaService],
    exports: [MitaService],
})
export class MitaModule {}
