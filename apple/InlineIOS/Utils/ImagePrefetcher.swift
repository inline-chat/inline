import InlineKit
import InlineProtocol
import InlineUI
import Logger
import Nuke
import NukeExtensions
import NukeUI
import Foundation
import UIKit


actor ImagePrefetcher {
    static let shared = ImagePrefetcher()
    
    // MARK: - Private Properties
    
    /// Active prefetch operations mapped by photo ID
    private var prefetchTasks: [Int64: Task<Void, Never>] = [:]
    
    /// Set of photo IDs that are already cached or being prefetched
    private var prefetchedPhotoIDs = Set<Int64>()

    /// Cancellable tiny-thumbnail warmups requested by collection-view prefetching.
    private var thumbnailPrefetches: [InlineTinyThumbnailWarmup: Set<Int64>] = [:]
    private var thumbnailPrefetchCleanupTasks: [InlineTinyThumbnailWarmup: Task<Void, Never>] = [:]
    
    /// Maximum number of concurrent prefetch operations
    private let maxConcurrentPrefetches = 15
    
    private let pipeline = ImagePipeline.shared
    
    private let prefetchQueue = DispatchQueue(
        label: "com.inline.imagePrefetcher",
        qos: .utility,
        attributes: .concurrent
    )
    
    // MARK: - Initialization
    
    private init() {
    }
    
    // MARK: - Public Methods
    
    /// Prefetch images for a collection of messages
    /// - Parameters:
    ///   - messages: Array of messages that may contain images to prefetch
    ///   - scale: The display scale of the list that will show them
    func prefetchImages(for messages: [FullMessage], scale: CGFloat) async {
        let thumbnailWarmup = await prepareThumbnails(for: messages)
        trackThumbnailPrefetch(thumbnailWarmup, messages: messages)

        let messagesToPrefetch = messages.filter { $0.photoInfo != nil }
        
        guard !messagesToPrefetch.isEmpty else { return }
        
        // Limit concurrent prefetches to avoid overwhelming resources
        let limitedMessages = Array(messagesToPrefetch.prefix(maxConcurrentPrefetches))
        
        #if DEBUG
        Log.shared.debug("Starting prefetch for \(limitedMessages.count) images on background thread")
        #endif
        
        for message in limitedMessages {
            await prefetchImage(for: message, scale: scale)
        }
    }

    /// Prepare lightweight stripped thumbnails used as first-frame placeholders.
    /// The actual render work is prioritized and queued off the main thread by InlineUI.
    @discardableResult
    func prepareThumbnails(
        for messages: [FullMessage],
        includeSupportingMedia: Bool = true,
        priority: InlineTinyThumbnailWarmupPriority = .nearby
    ) async -> InlineTinyThumbnailWarmup {
        let limitedMessages = Array(messages.prefix(maxConcurrentPrefetches * 2))
        return await InlineTinyThumbnailPrewarmer.beginWarmup(
            for: limitedMessages,
            includeSupportingMedia: includeSupportingMedia,
            priority: priority
        )
    }
    
    func cancelAllPrefetching() async {
        for task in prefetchTasks.values {
            task.cancel()
        }
        for thumbnailWarmup in Array(thumbnailPrefetches.keys) {
            await InlineTinyThumbnailPrewarmer.cancel(thumbnailWarmup)
        }
        for cleanupTask in thumbnailPrefetchCleanupTasks.values {
            cleanupTask.cancel()
        }
        prefetchTasks.removeAll()
        prefetchedPhotoIDs.removeAll()
        thumbnailPrefetches.removeAll()
        thumbnailPrefetchCleanupTasks.removeAll()
        
        #if DEBUG
        Log.shared.debug("Cancelled all prefetching operations")
        #endif
    }
    
    /// Cancel prefetching for specific messages
    /// - Parameter messages: Array of messages to cancel prefetching for
    func cancelPrefetching(for messages: [FullMessage]) async {
        let messageIDs = Set(messages.map(\.id))
        for (warmup, prefetchedMessageIDs) in Array(thumbnailPrefetches) {
            let remainingMessageIDs = prefetchedMessageIDs.subtracting(messageIDs)
            if remainingMessageIDs.isEmpty {
                await InlineTinyThumbnailPrewarmer.cancel(warmup)
                thumbnailPrefetches[warmup] = nil
                thumbnailPrefetchCleanupTasks.removeValue(forKey: warmup)?.cancel()
            } else {
                thumbnailPrefetches[warmup] = remainingMessageIDs
            }
        }

        for message in messages {
            guard let photoInfo = message.photoInfo else { continue }
            
            let photoId = photoInfo.id
            
            if let task = prefetchTasks[photoId] {
                task.cancel()
                prefetchTasks.removeValue(forKey: photoId)
                prefetchedPhotoIDs.remove(photoId)
            }
        }
    }
    
    /// Clear all prefetch operations and cached state
    func clearCache() async {
        await cancelAllPrefetching()
        
        #if DEBUG
        Log.shared.debug("ImagePrefetcher cache cleared")
        #endif
    }
    
  
    // MARK: - Private Methods
    
    /// Prefetch a single image for a message
    /// - Parameter message: Message containing the image to prefetch
    private func prefetchImage(for message: FullMessage, scale: CGFloat) async {
        // The size the bubble will show, not the full photo.
        guard let photoInfo = await MainActor.run(body: {
            NewPhotoView.displayedPhotoInfo(for: message, scale: scale)
        }) else { return }
        
        let photoId = photoInfo.id
        
        if prefetchedPhotoIDs.contains(photoId) || prefetchTasks[photoId] != nil {
            return
        }
        
        if let photoSize = photoInfo.displayPhotoSize(), let localPath = photoSize.localPath {
            prefetchedPhotoIDs.insert(photoId)
            let localUrl = FileCache.getUrl(for: .photos, localPath: localPath)
            await prefetchLocalImage(url: localUrl, photoId: photoId)
        }
        else {
            let sizeBytes = photoInfo.displayPhotoSize()?.size.map(Int64.init)
            guard await AutoDownloadPolicy.shouldDownload(kind: .media, sizeBytes: sizeBytes) else {
                return
            }

            prefetchedPhotoIDs.insert(photoId)

            let task = Task.detached(priority: .low) { [weak self] in
                guard let self = self else { return }

                // Prefetch priority: bubbles on screen go first, and one that shows this photo
                // raises it. Cancelling this task stops the transfer unless such a bubble joined.
                let localUrl = await FileCache.shared.downloadAndWait(
                    photo: photoInfo, reloadMessageOnFinish: message.message, priority: .prefetch
                )

                if Task.isCancelled { return }

                if let localUrl {
                    await self.prefetchLocalImage(url: localUrl, photoId: photoId)
                }

                #if DEBUG
                Log.shared.debug("Successfully downloaded and prefetched image for message \(message.id)")
                #endif

                await self.removePrefetchTask(for: photoId)
            }
            
            prefetchTasks[photoId] = task
        }
    }
    
    /// Prefetch a local image
    /// - Parameters:
    ///   - url: URL of the local image to prefetch
    ///   - photoId: ID of the photo being prefetched
    private func prefetchLocalImage(url: URL, photoId: Int64) async {
        let task = Task.detached(priority: .low) { [weak self] in
            guard let self = self else { return }
            
            // The bubble's request (same URL and processors), so its decode lands in the memory
            // cache the bubble reads.
            let request = ImageRequest(
                url: url,
                processors: [.resize(width: 300)],
                priority: .low
            )
            
            do {
                _ = try await self.pipeline.image(for: request)
                
                if Task.isCancelled { return }
                
                #if DEBUG
                Log.shared.debug("Successfully prefetched local image for photo ID: \(photoId)")
                #endif
            } catch {
                if !Task.isCancelled {
                    #if DEBUG
                    Log.shared.error("Local prefetch failed for photo ID \(photoId): \(error.localizedDescription)")
                    #endif
                }
            }
            
            await self.removePrefetchTask(for: photoId)
        }
        
        prefetchTasks[photoId] = task
    }
    
    /// Remove a prefetch task from tracking
    /// - Parameter photoId: ID of the photo whose task should be removed
    private func removePrefetchTask(for photoId: Int64) async {
        prefetchTasks.removeValue(forKey: photoId)
    }

    private func trackThumbnailPrefetch(
        _ warmup: InlineTinyThumbnailWarmup,
        messages: [FullMessage]
    ) {
        thumbnailPrefetches[warmup] = Set(messages.map(\.id))
        thumbnailPrefetchCleanupTasks[warmup]?.cancel()
        thumbnailPrefetchCleanupTasks[warmup] = Task.detached(priority: .utility) { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            await InlineTinyThumbnailPrewarmer.cancel(warmup)
            await self?.finishThumbnailPrefetch(warmup)
        }
    }

    private func finishThumbnailPrefetch(_ warmup: InlineTinyThumbnailWarmup) {
        thumbnailPrefetches[warmup] = nil
        thumbnailPrefetchCleanupTasks[warmup] = nil
    }

    /// Prefetch images in batches to reduce the number of tasks
    /// - Parameters:
    ///   - messages: Array of messages to prefetch
    ///   - scale: The display scale of the list that will show them
    ///   - batchSize: Size of each batch
    func prefetchImagesInBatches(for messages: [FullMessage], scale: CGFloat, batchSize: Int = 4) async {
        let thumbnailWarmup = await prepareThumbnails(for: messages)
        trackThumbnailPrefetch(thumbnailWarmup, messages: messages)

        let messagesToPrefetch = messages.filter { message in
            guard let photoInfo = message.photoInfo else { return false }
            return !prefetchedPhotoIDs.contains(photoInfo.id) && prefetchTasks[photoInfo.id] == nil
        }
        
        guard !messagesToPrefetch.isEmpty else { return }
        
        for batchStart in stride(from: 0, to: messagesToPrefetch.count, by: batchSize) {
            let end = min(batchStart + batchSize, messagesToPrefetch.count)
            let batch = Array(messagesToPrefetch[batchStart..<end])
            
            let task = Task.detached(priority: .low) { [weak self] in
                guard let self = self else { return }
                
                for message in batch {
                    if Task.isCancelled { break }
                    
                    await self.prefetchImage(for: message, scale: scale)
                }
            }
            
            for message in batch {
                if let photoInfo = message.photoInfo {
                    prefetchTasks[photoInfo.id] = task
                    prefetchedPhotoIDs.insert(photoInfo.id)
                }
            }
        }
    }
    
    /// Check if a photo is already being prefetched
    /// - Parameter photoId: The photo ID to check
    /// - Returns: Boolean indicating if the photo is being prefetched
    func isBeingPrefetched(photoId: Int64) -> Bool {
        prefetchedPhotoIDs.contains(photoId) || prefetchTasks[photoId] != nil
    }
}
