import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { EmailDeliveryService } from './email-delivery.service';
import { TenantContextService } from '../../common/context/tenant-context.service';

@Module({
  controllers: [AuthController],
  providers: [AuthService, EmailDeliveryService, TenantContextService],
  exports: [AuthService, EmailDeliveryService, TenantContextService],
})
export class IamModule {}
