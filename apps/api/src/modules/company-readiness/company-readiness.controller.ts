import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { TenantContext } from '@restaurant-cloud/domain-kernel';
import { CompanyReadinessQuerySchema } from '@restaurant-cloud/shared-contracts';
import { TenantContextGuard } from '../../common/guards/tenant-context.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import { CompanyReadinessService } from './company-readiness.service';

@Controller('api/v1/legal-entities')
@UseGuards(TenantContextGuard, PermissionsGuard)
export class CompanyReadinessController {
  constructor(private readonly readinessService: CompanyReadinessService) {}

  @Get('readiness')
  @RequirePermissions('company.readiness.view')
  async listReadiness(
    @CurrentContext() context: TenantContext,
    @Query() query: Record<string, unknown>,
  ) {
    const validated = CompanyReadinessQuerySchema.parse(query);
    const data = await this.readinessService.listReadiness(context, validated);
    return { success: true, data };
  }

  @Get(':id/readiness')
  @RequirePermissions('company.readiness.view')
  async getEntityReadiness(
    @CurrentContext() context: TenantContext,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const data = await this.readinessService.getEntityReadiness(context, id);
    return { success: true, data };
  }
}
