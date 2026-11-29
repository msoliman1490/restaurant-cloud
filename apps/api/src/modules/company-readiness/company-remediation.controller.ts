import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { TenantContext } from '@restaurant-cloud/domain-kernel';
import {
  RemediationExecuteRequestSchema,
  RemediationPreviewRequestSchema,
} from '@restaurant-cloud/shared-contracts';
import { TenantContextGuard } from '../../common/guards/tenant-context.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { RequireIdempotencyKey } from '../../common/decorators/require-idempotency.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import { CompanyRemediationService } from './company-remediation.service';

@Controller('api/v1/legal-entities/:id/remediation')
@UseGuards(TenantContextGuard, PermissionsGuard)
export class CompanyRemediationController {
  constructor(private readonly remediationService: CompanyRemediationService) {}

  @Post('preview')
  @RequirePermissions('company.remediation.preview')
  async previewRemediation(
    @CurrentContext() context: TenantContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    const validated = RemediationPreviewRequestSchema.parse(body);
    const data = await this.remediationService.previewRemediation(context, id, validated);
    return { success: true, data };
  }

  @Post('execute')
  @RequirePermissions('company.remediation.execute')
  @RequireIdempotencyKey()
  async executeRemediation(
    @CurrentContext() context: TenantContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const validated = RemediationExecuteRequestSchema.parse(body);
    const data = await this.remediationService.executeRemediation(
      context,
      id,
      validated,
      idempotencyKey || undefined,
    );
    return { success: true, data };
  }

  @Get('history')
  @RequirePermissions('company.remediation.history.view')
  async getRemediationHistory(
    @CurrentContext() context: TenantContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const data = await this.remediationService.getRemediationHistory(
      context,
      id,
      page ? Number(page) : 1,
      pageSize ? Number(pageSize) : 20,
    );
    return { success: true, data };
  }
}
