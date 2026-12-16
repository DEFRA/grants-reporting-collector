import { config } from '#/config.js'
import { initialiseClient, uploadBlob } from '@defra/grants-config-utils/s3-interactions'
import { MONGODB_DUPLICATE_KEY_ERROR } from '#/common/constants.js'
import { trackEvent } from '#/common/helpers/logging/logger.js'
import { validateReportingEvent } from '@defra/grants-reporting-publisher'

export const processInputMessage = async (db, metrics, message, logger, attributes, sentTimestamp) => {
  await metrics.counter('reporting-message-received')
  const { valid, errors, value } = validateReportingEvent(message)
  if (!valid) {
    await metrics.counter('reporting-message-received-invalid')
    logger.error(`Invalid Reporting event, cannot process: ${errors}`)
    throw new Error(`Invalid Reporting event, cannot process: ${errors}`)
  }
  const { messageId } = attributes
  const {
    service,
    eventData: { agreementId, eventType }
  } = value
  if (await checkForDuplicate(db, logger, messageId, agreementId, eventType)) {
    return
  }

  logger.info(`Received New Reporting event (${eventType}): ${JSON.stringify(attributes)}`)
  await metrics.counter('reporting-message-received-success')
  await metrics.counter(`reporting-message-received-success-${eventType}`)

  // Events sent back to back, such as the batches of a snapshot, can reach the queue in the same millisecond.
  // Without the message id they would get the same file name and one would replace the other.
  // The timestamp stays first: the processor sorts by name.
  const fileName = messageId ? `${sentTimestamp}-${messageId}` : sentTimestamp

  try {
    await uploadBlob(logger, `reporting-events/${service}/${eventType}/${fileName}.json`, JSON.stringify(value))
  } catch (err) {
    logger.error(`Failed to upload Reporting event to S3: ${err.message}`)
    //rollback processed indicator if upload failed
    await db.collection('processed_messages').deleteOne({ _id: messageId })
    throw err
  }
}

const checkForDuplicate = async (db, logger, messageId, agreementId, eventType) => {
  if (messageId) {
    try {
      await db.collection('processed_messages').insertOne({ _id: messageId, processedAt: new Date() })
    } catch (err) {
      if (err.code === MONGODB_DUPLICATE_KEY_ERROR) {
        logger.info(`Receipt of a duplicate message: ${messageId}`)
        trackEvent(logger, 'duplicate-message', 'inbound', {
          reference: `messageId: ${messageId}, agreementId: ${agreementId}, eventType: ${eventType}`
        })
        return true
      }
      throw err
    }
  }
  return false
}

export const setupS3Client = () => {
  initialiseClient({
    region: config.get('aws.region'),
    endpoint: config.get('aws.endpointUrl'),
    forcePathStyle: config.get('aws.s3.forcePathStyle'),
    bucketNameOverride: config.get('aws.s3.bucketName')
  })
}
