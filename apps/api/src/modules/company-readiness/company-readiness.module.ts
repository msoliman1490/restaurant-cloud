import { Module } from '@nestjs/common';
import { CompanyReadinessService } from './company-readiness.service';
import { CompanyRemediationService } from './company-remediation.service';
import { CompanyReadinessController } from './company-readiness.controller';
import { CompanyRemediationController } from './company-remediation.controller';
import { TenantContextService } from '../../common/context/tenant-context.service';

@Module({
  controllers: [CompanyReadinessController, CompanyRemediationController],
  providers: [CompanyReadinessService, CompanyRemediationService, TenantContextService],
  exports: [CompanyReadinessService, CompanyRemediationService],
})
export class CompanyReadinessModule {}
